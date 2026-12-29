import assert from 'node:assert/strict';
import test from 'node:test';
import { compileSong } from '../src/music/notation.js';
import { SONGS } from '../src/music/songs.js';
import { ORIGINALS } from '../src/music/originals.js';
import { barTimes, findFaults, lintBar, scoreDigest, toSong } from '../src/ai/score.js';
import { guideOfWork, normalizeGuide } from '../src/ai/guide.js';
import { readDraft } from '../src/ai/compose.js';

const len = (line, track, beats) => lintBar(line, track, beats).error;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≠ ${b}`);

test('合法的小节原样通过', () => {
  for (const [line, track, beats] of [
    ['mf 6, 1 2 3', 'm', 4], ["5. 6_ ^5 3 2", 'm', 4], ["3'*4 2'*4! 1'_ 6_ 5", 'm', 4], ['~6,,+3,+6,+3+6! - - -', 'm', 4],
    ['- - 1 2', 'm', 4], ['1_. 2= #4_ b7_ 1', 'm', 3], ['D_ d_ x x R -', 'd', 5], ['1_+5 2_+6', 'h', 1], ["1''=_ 6'=_ 5= 3_ 1", 'm', 2],
  ]) assert.deepEqual(lintBar(line, track, beats), { error: '', fixed: line });
  assert.deepEqual(lintBar('', 'h', 3), { error: '', fixed: '0 0 0' });
});

test('写错的小节能被指出，并修成正好的拍数', () => {
  const wrong = [
    ['1 2 3', 'm', 4], ['1 2 3 5 6', 'm', 4], ['1 2 3_ 5 -', 'm', 4], ['1 8 3 4', 'm', 4], ['D 1 D 1', 'd', 4], ['D x 1 1', 'm', 4],
    ['1. 2. 3. 5.', 'm', 4], ['1= 2 3', 'q', 3], ['(1 2 3 5)x2', 'm', 4], ['~1,+5,+1. 2 2 2', 'm', 4], ['1_ - - - -', 'b', 4], ['1=_ 2 2 2 2', 'm', 4],
  ];
  for (const [line, track, beats] of wrong) {
    const { error, fixed } = lintBar(line, track, beats);
    assert.notEqual(error, '', line);
    assert.equal(len(fixed, track, beats), '', `${line} → ${fixed}`);
  }
});

test('坏稿也能变成可演奏的曲子，小节时间不漂移', () => {
  const bar = (m, extra = {}) => ({ m, h: '', b: '', q: '', d: '', ...extra });
  const raw = {
    title: '试', genre: '', tonality: '', reverb: 999, intro: '介',
    sections: [
      { name: '一', key: 62, beats: 4, tempo: 60, tempoEnd: 0, rampBars: 0, bars: [bar('1 2 3'), bar('垃圾 5 5 5 5 5', { b: '1,, - - -' })], guide: [{ bar: 1, title: '题', text: '文' }] },
      { name: '空', key: 62, beats: 4, tempo: 60, tempoEnd: 0, rampBars: 0, bars: [], guide: [] },
      { name: '二', key: 999, beats: 3, tempo: 120, tempoEnd: 60, rampBars: 1, bars: [bar(''), bar('1 - -')], guide: [{ bar: 9, title: '越界', text: '文' }, { bar: 1, title: '题', text: '文' }] },
    ],
  };
  assert.equal(findFaults(raw).length, 2);
  const song = toSong(raw, { id: 'x' });
  const comp = compileSong(song);
  assert.deepEqual(song.sections[1].tracks.h, undefined);
  const t = barTimes(comp);
  assert.deepEqual(t.map((x) => [x.section, x.bar]), [[1, 1], [1, 2], [2, 1], [2, 2]]);
  [0, 4, 8, 9.5].forEach((v, i) => near(t[i].t, v));
  assert.deepEqual(guideOfWork(raw, comp).sections.map((s) => s.t), [0, 8]);
});

test('示范曲：没有错小节，赏析与小节对得上', () => {
  assert.equal(new Set([...ORIGINALS, ...SONGS].map((s) => s.id)).size, ORIGINALS.length + SONGS.length);
  for (const { id, raw } of ORIGINALS) {
    assert.deepEqual(findFaults(raw), [], id);
    const comp = compileSong(toSong(raw, { id }));
    const guide = guideOfWork(raw, comp);
    assert.equal(guide.sections.length, raw.sections.reduce((n, s) => n + s.guide.length, 0), `${id} 的赏析被丢掉了`);
    assert.ok(comp.duration > 60 && comp.duration < 220, `${id} ${comp.duration}`);
    for (const e of comp.events) {
      if (e.kind === 'qing') assert.ok(e.midi >= 60 && e.midi <= 83, `${id} 磬 ${e.midi}`);
      if (e.kind === 'bell') assert.ok(e.midi >= 36 && e.midi <= 94, `${id} 钟 ${e.midi}`);
    }
  }
});

test('每首内置曲目都能整理成文字，一小节不少', () => {
  for (const song of SONGS) {
    const comp = compileSong(song);
    const digest = scoreDigest(song, comp);
    assert.equal(digest.split('\n').filter((l) => /^\d+ @/.test(l)).length, barTimes(comp).length, song.id);
  }
  const qinwang = SONGS.find((s) => s.id === 'qinwang');
  assert.match(scoreDigest(qinwang, compileSong(qinwang)), /^1 @0:00 d: pp R - - -$/m);
});

test('赏析校正：从头开始，越界和贴太近的去掉', () => {
  const comp = compileSong(SONGS[0]);
  const s = (section, bar) => ({ section, bar, title: '题', text: '文' });
  const g = normalizeGuide({ genre: '曲', intro: '介', tips: [{ head: '听鼓：', body: '重' }], sections: [s(2, 1), s(1, 3), s(1, 4), s(99, 1)] }, comp);
  assert.deepEqual(g.sections.map((x) => [x.section, x.bar]), [[1, 1], [2, 1]]);
  assert.equal(g.tips[0].head, '听鼓');
  assert.throws(() => normalizeGuide({ intro: '介', sections: [] }, comp), /不完整/);
});

test('边写边读：没写完的 JSON 也能取出曲名、段名和旋律', () => {
  const d = readDraft('{"title":"雨停了","genre":"x","sections":[{"name":"初晴","key":62,"bars":[{"m":"1 2 3 5","h":""},{"m":"6 - ');
  assert.deepEqual(d, { title: '雨停了', section: '初晴', bars: [{ section: 1, m: '1 2 3 5' }], writingNotes: false });
});
