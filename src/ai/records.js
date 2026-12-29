// 我的记录：写好的曲子和赏析，都存在这个浏览器里。

const PREFIX = 'bianzhong.';
const store = (() => {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
})();

const read = (key) => {
  try {
    return JSON.parse(store.getItem(PREFIX + key));
  } catch {
    return null;
  }
};

export function listWorks() {
  const out = [];
  for (let i = 0; i < (store?.length ?? 0); i++) {
    const key = store.key(i);
    if (!key.startsWith(`${PREFIX}work:`)) continue;
    const work = read(key.slice(PREFIX.length));
    if (work?.id && Array.isArray(work.raw?.sections)) out.push(work);
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/** 存不下时返回 false */
function write(key, value) {
  try {
    store.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
export function saveWork(work) {
  navigator.storage?.persist?.().catch(() => {}); // 请浏览器别在空间紧张时清掉
  return write(`work:${work.id}`, work);
}
export const removeWork = (id) => store?.removeItem(`${PREFIX}work:${id}`);
export const loadGuide = (songId) => read(`guide:${songId}`);
export const saveGuide = (songId, guide) => write(`guide:${songId}`, guide);

export function downloadText(name, content) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name.replace(/[\\/:*?"<>|]/g, '_');
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
