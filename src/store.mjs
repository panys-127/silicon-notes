import fs from 'node:fs';
import path from 'node:path';

/**
 * 极简 JSON 文件存储：所有留言放在一个数组里，最新的在最后。
 * 单进程、同步写入，对付一个小留言板足够了。
 */
export function createStore({ dataFile, maxMessages }) {
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });

  let messages = read();
  let nextId = messages.reduce((max, item) => Math.max(max, Number(item?.id) || 0), 0) + 1;

  function read() {
    try {
      const raw = fs.readFileSync(dataFile, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : parsed?.messages;
      if (!Array.isArray(list)) return [];
      return list.filter((m) =>
        m && typeof m === 'object'
        && Number.isFinite(Number(m.id))
        && typeof m.name === 'string'
        && typeof m.msg === 'string'
        && typeof m.createdAt === 'string');
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.error('[store] 读取数据文件失败，将从空留言墙开始：', err.message);
      }
      return [];
    }
  }

  function save() {
    const tmp = `${dataFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, messages }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, dataFile);
  }

  return {
    get total() {
      return messages.length;
    },
    /** 返回最新的 limit 条（最新的在前） */
    recent(limit) {
      const out = [];
      for (let i = messages.length - 1; i >= 0 && out.length < limit; i--) out.push(messages[i]);
      return out;
    },
    add({ name, from, msg }) {
      const item = { id: nextId++, name, from: from || '', msg, createdAt: new Date().toISOString() };
      messages.push(item);
      if (messages.length > maxMessages) messages = messages.slice(messages.length - maxMessages);
      save();
      return item;
    },
    /** 按 id 删除一张便签，返回是否删掉了东西 */
    remove(id) {
      const target = Number(id);
      const index = messages.findIndex((m) => Number(m.id) === target);
      if (index === -1) return false;
      messages.splice(index, 1);
      save();
      return true;
    },
  };
}
