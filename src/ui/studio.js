// AI 作曲与赏析的界面：作曲简牍、我的曲、赏析卡、节目单、密钥。
// 与演奏系统只通过 host 交往：select(song) / stop() / seek(t) / play() / isPlaying() / layout() / started()。

import { getKey, setKey, clearKey, isKeyRemembered, MODEL_LABEL } from '../ai/claude.js';
import { composePiece } from '../ai/compose.js';
import { generateGuide, guideOfWork, normalizeGuide } from '../ai/guide.js';
import { songToText, toSong } from '../ai/score.js';
import { downloadText, listWorks, loadGuide, removeWork, saveGuide, saveWork } from '../ai/records.js';
import { compileSong, DYN, parseNote } from '../music/notation.js';
import { ORIGINALS } from '../music/originals.js';
import { SONGS } from '../music/songs.js';

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids.filter((k) => k !== null && k !== undefined));
  return node;
};
const dollars = (c) => (Number.isFinite(c) ? `，花费约 $${c.toFixed(2)}` : '');
const day = (t) => new Date(t).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
const seconds = (since) => Math.round((Date.now() - since) / 1000);

const SPARKS = ['月夜渡江，听见对岸的钟', '出征前夜，营火一盏盏灭了', '加班到很晚，出门发现下雪了', '祭祀开始前，所有人都不说话', '小时候外婆家的院子', '一场没有告别的离开'];

export function initStudio(host) {
  // ───────────── 曲目 ─────────────
  const songOfWork = (work) => ({ ...toSong(work.raw, { id: `work-${work.id}`, era: day(work.createdAt) }), raw: work.raw, work });
  const originals = ORIGINALS.map((o) => ({ ...toSong(o.raw, { id: o.id }), raw: o.raw, mood: o.mood }));
  let works = listWorks().flatMap((w) => {
    try {
      return [songOfWork(w)];
    } catch {
      return []; // 存档损坏的跳过，不影响其余曲目
    }
  });

  let song = null;
  let comp = null;
  let guide = null; // 当前曲的赏析（带时间）

  function card(s) {
    const secs = s.sections.map((x) => x.name.split(' · ')[0]).join(' · ');
    const node = el('div', { className: 'song-card' },
      el('div', {}, el('span', { className: 't', textContent: s.title }), el('span', { className: 's', textContent: s.era })),
      el('div', { className: 'd', textContent: s.desc }),
      el('div', { className: 'm', textContent: secs }));
    node.dataset.id = s.id;
    node.classList.toggle('active', s.id === song?.id);
    node.addEventListener('click', () => host.select(s));
    return node;
  }
  function drawLists() {
    $('work-list').replaceChildren(...works.map(card));
    $('works-group').hidden = !works.length;
  }
  $('original-list').replaceChildren(...originals.map(card));
  $('song-list').replaceChildren(...SONGS.map(card));
  drawLists();

  // ───────────── 提示条 ─────────────
  let toastTimer = 0;
  function toast(message, { action, onAction, ms = 6000 } = {}) {
    clearTimeout(toastTimer);
    const box = $('toast');
    box.replaceChildren(el('span', { textContent: message }));
    if (action) box.append(el('button', { className: 'link', textContent: action, onclick: () => (hideToast(), onAction()) }));
    else box.append(el('button', { className: 'link', textContent: '知道了', onclick: hideToast }));
    box.classList.add('show');
    if (ms) toastTimer = setTimeout(hideToast, ms);
  }
  const hideToast = () => $('toast').classList.remove('show');

  // ───────────── 弹窗 ─────────────
  document.querySelectorAll('dialog').forEach((d) => {
    d.addEventListener('click', (e) => {
      // 点在纸外面即关闭；填了字的作曲简牍关掉也不丢内容
      if (e.target !== d) return;
      const r = d.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
    });
    d.querySelector('.close').addEventListener('click', () => d.close());
    d.addEventListener('close', () => document.activeElement?.blur()); // 空格键还给建鼓
  });

  // ───────────── 密钥 ─────────────
  let keyWaiter = null;
  function openKeycard(message = '') {
    $('key-input').value = '';
    $('key-input').placeholder = getKey() ? '已保存，填新的会替换' : 'sk-ant-…';
    $('key-remember').checked = !getKey() || isKeyRemembered();
    $('key-clear').hidden = !getKey();
    $('key-error').textContent = message;
    if (!$('keycard').open) $('keycard').showModal();
    $('key-input').focus();
  }
  /** 有密钥就直接放行；没有就请用户填，填好返回 true */
  const needKey = () => {
    if (getKey()) return Promise.resolve(true);
    openKeycard();
    return new Promise((resolve) => (keyWaiter = resolve));
  };
  $('key-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = $('key-input').value.trim();
    if (!/^sk-ant-\S{8,}$/.test(key)) {
      $('key-error').textContent = '密钥应以 sk-ant- 开头，请检查是否复制完整。';
      return;
    }
    try {
      setKey(key, $('key-remember').checked);
    } catch {
      $('key-error').textContent = '浏览器不允许保存密钥，请检查隐私设置。';
      return;
    }
    $('keycard').close();
  });
  $('key-clear').addEventListener('click', () => {
    clearKey();
    $('keycard').close();
    toast('密钥已清除');
  });
  $('keycard').addEventListener('close', () => {
    $('key-input').value = '';
    syncComposer();
    keyWaiter?.(!!getKey());
    keyWaiter = null;
  });
  $('btn-key').addEventListener('click', () => openKeycard());

  // ───────────── 作曲 ─────────────
  let composing = null; // { controller, base, draft, since }
  const mood = $('mood');

  function openComposer() {
    syncComposer();
    if (!$('composer').open) $('composer').showModal();
    if (!composing) mood.focus();
  }
  function syncComposer() {
    $('compose-write').hidden = !!composing;
    $('compose-draft').hidden = !composing;
    $('btn-write').disabled = !mood.value.trim();
    $('btn-key').textContent = getKey() ? '更换 Claude 密钥' : '需要你自己的 Claude 密钥';
    $('btn-compose').classList.toggle('busy', !!composing);
    if (!composing) {
      $('compose-hint').textContent = '写下一句话，请 Claude 谱成钟乐';
      return;
    }
    const { draft, since, base } = composing;
    const n = draft?.bars.length ?? 0;
    $('draft-title').textContent = draft?.title ? `《${draft.title}》` : base ? '正在想怎么改' : '正在读你写的话';
    const status = !n ? `Claude 在构思，${seconds(since)} 秒`
      : draft.fixing ? '回头改几个写错的小节'
        : draft.writingNotes ? `${n} 小节写完了，正在写节目单` : `${draft.section}，写到第 ${n} 小节`;
    $('draft-status').textContent = status;
    $('compose-hint').textContent = status;
  }
  setInterval(() => composing && syncComposer(), 500);

  // 一小节旋律写在一片竹简上，自右向左排开
  function slip(line) {
    const node = el('div', { className: 'slip' });
    for (const tok of line.split(/\s+/)) {
      if (!tok || Object.hasOwn(DYN, tok) || tok[0] === '^') continue;
      if (tok === '-') {
        node.append(el('i', { textContent: '｜' }));
        continue;
      }
      try {
        const p = parseNote(tok.replace(/^~/, '').split('+').at(-1));
        node.append(el('b', { textContent: p.degree || '〇', className: `${p.oct > 0 ? 'hi' : p.oct < 0 ? 'lo' : ''}${p.dur < 1 ? ' short' : ''}` }));
      } catch {
        // 还没写对的记号先不画，交稿前会校验
      }
    }
    return node;
  }
  let slipsDrawn = 0;
  function drawSlips(bars) {
    const box = $('slips');
    if (!bars.length) {
      box.replaceChildren();
      slipsDrawn = 0;
    }
    for (; slipsDrawn < bars.length; slipsDrawn++) {
      const node = slip(bars[slipsDrawn].m);
      if (slipsDrawn && bars[slipsDrawn].section !== bars[slipsDrawn - 1].section) node.classList.add('new-section');
      box.append(node);
    }
    box.scrollLeft = -box.scrollWidth; // 自右向左排版时，最新的在最左边
  }

  async function compose(words, base = null) {
    if (composing || !words.trim()) return;
    if (!(await needKey()) || composing) return;
    const job = (composing = { controller: new AbortController(), base, draft: null, since: Date.now() });
    $('compose-error').textContent = '';
    drawSlips([]);
    openComposer();
    try {
      const { raw, cost } = await composePiece({
        mood: words, base: base && { raw: base.raw, mood: base.mood }, signal: job.controller.signal,
        onDraft(draft) {
          job.draft = draft;
          syncComposer();
          drawSlips(draft.bars);
        },
      });
      const work = { id: Date.now().toString(36), createdAt: Date.now(), mood: base ? `${base.mood}\n\n改写：${words}` : words, raw, cost };
      const made = songOfWork(work);
      guideOfWork(raw, compileSong(made)); // 赏析不合用会在这里报错
      const saved = saveWork(work);
      composing = null;
      if (!base) mood.value = '';
      works = [made, ...works];
      drawLists();
      syncComposer();
      const wasWaiting = $('composer').open;
      $('composer').close();
      if (!saved) toast('浏览器存储空间不够，这首没能保存，请先在节目单里导出简谱', { ms: 0 });
      if (wasWaiting || !host.isPlaying()) present(made);
      else if (saved) toast(`《${made.title}》写好了`, { action: '去听', onAction: () => present(made), ms: 0 });
    } catch (e) {
      composing = null;
      syncComposer();
      if (e.needKey) openKeycard(e.message);
      else if (!e.cancelled) {
        $('compose-error').textContent = e.message;
        if (!$('composer').open) toast(`曲子没写成：${e.message}`, { ms: 9000 });
      }
    }
  }
  /** 新曲写好：摆上钟架，先给看节目单，点「开始听」再演奏 */
  function present(s) {
    host.select(s, { autoplay: false });
    openProgramme();
  }

  $('btn-compose').addEventListener('click', openComposer);
  mood.addEventListener('input', syncComposer);
  mood.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('compose-form').requestSubmit();
  });
  $('compose-form').addEventListener('submit', (e) => {
    e.preventDefault();
    compose(mood.value);
  });
  $('sparks').append(...SPARKS.map((s) => el('button', { type: 'button', textContent: s, onclick: () => ((mood.value = s), syncComposer(), mood.focus()) })));
  $('btn-abort').addEventListener('click', () => composing?.controller.abort());
  $('btn-aside').addEventListener('click', () => $('composer').close());
  window.addEventListener('beforeunload', (e) => composing && e.preventDefault()); // 正在写时误关页面会白花钱

  // ───────────── 赏析卡 ─────────────
  const waiting = new Map(); // 正在写的赏析：songId → { controller, written, since }
  let shown = -1;

  function setGuide() {
    const state = !song ? 'none' : guide ? 'ready' : waiting.has(song.id) ? 'wait' : 'ask';
    $('guide').dataset.state = state;
    shown = -1;
    if (state === 'ready') {
      $('guide-steps').replaceChildren(...guide.sections.map((s) => el('button', {
        title: s.title,
        ariaLabel: `从「${s.title}」开始听`,
        onclick: (e) => {
          e.currentTarget.blur();
          host.seek(s.t);
          tick(s.t + 0.01);
        },
      })));
      tick(0);
    } else if (state === 'wait') drawWait();
    host.layout();
  }
  function drawWait() {
    const job = waiting.get(song?.id);
    if (job) $('guide-wait').textContent = job.written ? `写到第 ${job.written} 段` : `Claude 正在读谱，${seconds(job.since)} 秒`;
  }
  setInterval(drawWait, 500);

  function tick(time) {
    if (!guide) return;
    let i = 0;
    guide.sections.forEach((s, k) => { if (time >= s.t - 0.05) i = k; });
    if (i === shown) return;
    const first = shown < 0;
    shown = i;
    [...$('guide-steps').children].forEach((b, k) => {
      b.classList.toggle('here', k === i);
      b.classList.toggle('past', k < i);
    });
    const put = () => {
      const s = guide?.sections[shown];
      if (!s) return;
      $('guide-title').textContent = s.title;
      $('guide-text').textContent = s.text;
      $('guide-body').classList.remove('turning');
    };
    clearTimeout(tick.timer);
    if (first) return put();
    $('guide-body').classList.add('turning');
    tick.timer = setTimeout(put, 320);
  }

  async function askGuide() {
    const target = { song, comp };
    if (!target.song || waiting.has(target.song.id) || !(await needKey())) return;
    if (waiting.has(target.song.id)) return;
    const job = { controller: new AbortController(), written: 0, since: Date.now() };
    waiting.set(target.song.id, job);
    const before = target.song.id === song?.id ? guide : null; // 重写时，失败要能退回旧的
    if (target.song.id === song?.id) guide = null;
    setGuide();
    try {
      const raw = await generateGuide({ ...target, signal: job.controller.signal, onProgress: (n) => ((job.written = n), drawWait()) });
      waiting.delete(target.song.id);
      if (!saveGuide(target.song.id, raw)) toast('浏览器存储空间不够，这份赏析只在这次有效');
      if (song?.id === target.song.id) {
        guide = { ...normalizeGuide(raw, comp), ai: true, cost: raw.cost };
        setGuide();
      } else toast(`《${target.song.title}》的赏析写好了`);
    } catch (e) {
      waiting.delete(target.song.id);
      if (song?.id === target.song.id) {
        guide = before;
        setGuide();
      }
      if (e.needKey) openKeycard(e.message);
      else if (!e.cancelled) toast(`赏析没写成：${e.message}`, { ms: 9000 });
    }
  }
  $('guide-ask').addEventListener('click', askGuide);
  $('guide-cancel').addEventListener('click', () => waiting.get(song?.id)?.controller.abort());
  $('guide-more').addEventListener('click', () => openProgramme());

  // ───────────── 节目单 ─────────────
  function openProgramme() {
    if (!song || !guide) return;
    const { work } = song;
    $('pg-kind').textContent = [work ? `${day(work.createdAt)}的曲子` : null, guide.genre, song.raw?.tonality].filter(Boolean).join(' · ');
    $('pg-title').textContent = song.title;
    $('pg-note').textContent = song.raw?.note ?? '';
    $('pg-note').hidden = !song.raw?.note;
    $('pg-intro').textContent = guide.intro;
    $('pg-tips').replaceChildren(...guide.tips.flatMap((t) => [el('dt', { textContent: t.head }), el('dd', { textContent: t.body })]));
    const words = work?.mood ?? song.mood;
    $('pg-mood').hidden = !words;
    $('pg-mood').open = false;
    $('pg-mood').querySelector('p').textContent = words ?? '';
    $('pg-revise').hidden = $('pg-delete').hidden = !work;
    $('pg-redo').hidden = !guide.ai;
    $('pg-try').hidden = !!work;
    $('revise-form').hidden = true;
    $('revise-text').value = '';
    $('pg-delete').textContent = '删除';
    $('pg-credit').textContent = work ? `由 ${MODEL_LABEL} 作曲并撰写赏析${dollars(work.cost)}。存在这个浏览器的「我的曲」里。`
      : guide.ai ? `赏析由 ${MODEL_LABEL} 根据谱面写成，可能有误${dollars(guide.cost)}。`
        : '由 Claude 作曲并撰写赏析。你也可以写下一句话，让它为你写一首。';
    $('pg-listen').textContent = host.isPlaying() ? '接着听' : '开始听';
    if (!$('programme').open) $('programme').showModal();
    $('programme').scrollTop = 0;
  }
  $('pg-listen').addEventListener('click', () => {
    $('programme').close();
    if (!host.isPlaying()) host.play();
  });
  $('pg-try').addEventListener('click', () => {
    $('programme').close();
    openComposer();
  });
  $('pg-redo').addEventListener('click', () => {
    $('programme').close();
    askGuide();
  });
  $('pg-export').addEventListener('click', () => downloadText(`${song.title}.txt`, songToText(song, guide)));
  $('pg-revise').addEventListener('click', () => {
    $('revise-form').hidden = false;
    $('revise-text').focus();
    $('revise-form').scrollIntoView({ block: 'end', behavior: 'smooth' });
  });
  $('revise-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const words = $('revise-text').value.trim();
    if (!words) return;
    if (composing) {
      toast('上一首还在写，等它写完再改');
      return;
    }
    const base = song.work;
    $('programme').close();
    compose(words, base);
  });
  $('pg-delete').addEventListener('click', () => {
    if ($('pg-delete').textContent === '删除') {
      $('pg-delete').textContent = '再点一次，永久删除';
      return;
    }
    const gone = song;
    removeWork(gone.work.id);
    works = works.filter((s) => s !== gone);
    $('programme').close();
    host.stop();
    drawLists();
    toast(`《${gone.title}》已删除`);
  });

  return {
    tick,
    /** 换了曲目 */
    show(nextSong, nextComp) {
      song = nextSong;
      comp = nextComp;
      guide = null;
      document.querySelectorAll('.song-card').forEach((c) => c.classList.toggle('active', c.dataset.id === song?.id));
      if (song && !waiting.has(song.id)) {
        try {
          const saved = song.raw ? null : loadGuide(song.id);
          if (song.raw) guide = guideOfWork(song.raw, comp);
          else if (saved) guide = { ...normalizeGuide(saved, comp), ai: true, cost: saved.cost };
        } catch {
          guide = null; // 存的赏析读不出来，就当没有，可以重写
        }
      }
      setGuide();
    },
    setGuideVisible(on) {
      $('guide').classList.toggle('off', !on);
      host.layout();
    },
    /** 赏析卡占去的左侧宽度 */
    inset() {
      const g = $('guide');
      return ['ready', 'wait'].includes(g.dataset.state) && !g.classList.contains('off') ? g.offsetLeft + g.offsetWidth : 0;
    },
  };
}
