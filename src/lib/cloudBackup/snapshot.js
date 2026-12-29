// 分片快照：整份 JSON 文本按 UTF-8 字节切块上传，清单行最后写入并清理旧分片。
// 清单行：{ __cloudBackup: 1, gen, chunks, size_bytes, created_at }
// 分片行：key = `<key>::<gen>::c<i>`，payload 为文本切片。
// gen 隔离新旧分片：全部分片写完才切清单，中途失败旧快照仍完整可读。
import { BACKUP_KEY, CHUNK_BYTES, CHUNK_SEP } from "./constants.js";

// 按 UTF-8 字节切分字符串，不切断代理对（emoji 等 4 字节字符）。
export function splitTextByBytes(text, maxBytes = CHUNK_BYTES) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = start;
    let bytes = 0;
    while (end < text.length) {
      const cp = text.codePointAt(end);
      const charLen = cp > 0xffff ? 2 : 1;
      const byteLen = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (bytes + byteLen > maxBytes && end > start) break;
      bytes += byteLen;
      end += charLen;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

function makeGen() {
  return `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

async function pruneSnapshotChunks(adapter, key, keepKeys) {
  const keys = await adapter.list(`${key}${CHUNK_SEP}`);
  const keep = new Set(keepKeys);
  const stale = (keys || []).filter((k) => typeof k === "string" && k.startsWith(`${key}${CHUNK_SEP}`) && !keep.has(k));
  if (stale.length) await adapter.del(stale);
}

// adapter 只需实现 put(key, payload)/get(key)/list(prefix)/del(keys)。
export async function pushSnapshotBlob(adapter, payload, { key = BACKUP_KEY, now = new Date().toISOString() } = {}) {
  const text = JSON.stringify(payload);
  const sizeBytes = Buffer.byteLength(text, "utf8");
  const chunks = splitTextByBytes(text);
  const gen = makeGen();
  const keys = [];
  for (let i = 0; i < chunks.length; i++) {
    const chunkKey = `${key}${CHUNK_SEP}${gen}${CHUNK_SEP}c${i}`;
    await adapter.put(chunkKey, chunks[i]);
    keys.push(chunkKey);
  }
  const manifest = JSON.stringify({
    __cloudBackup: 1,
    gen,
    chunks: chunks.length,
    size_bytes: sizeBytes,
    created_at: now,
  });
  await adapter.put(key, manifest);
  await pruneSnapshotChunks(adapter, key, keys);
  return { size_bytes: sizeBytes, chunks: chunks.length, gen };
}

// 云端还没有快照时返回 null；清单/分片损坏时抛错（调用方负责给出可读提示）。
export async function pullSnapshotBlob(adapter, { key = BACKUP_KEY } = {}) {
  const manifestText = await adapter.get(key);
  if (manifestText === null || manifestText === undefined || manifestText === "") return null;
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new Error("云端备份清单不是合法 JSON，可能已损坏；请重新备份");
  }
  if (!manifest || manifest.__cloudBackup !== 1 || !manifest.gen) {
    throw new Error("云端数据不是本应用写入的备份（缺少清单标记）");
  }
  const total = Number(manifest.chunks) || 0;
  const parts = [];
  for (let i = 0; i < total; i++) {
    const part = await adapter.get(`${key}${CHUNK_SEP}${manifest.gen}${CHUNK_SEP}c${i}`);
    if (part === null || part === undefined) {
      throw new Error(`云端备份分片缺失（${i + 1}/${total}），请重新备份`);
    }
    parts.push(part);
  }
  const text = parts.join("");
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("云端备份内容不是合法 JSON，可能已截断；请重新备份");
  }
  return {
    payload,
    meta: {
      size_bytes: manifest.size_bytes ?? Buffer.byteLength(text, "utf8"),
      chunks: total,
      created_at: manifest.created_at || null,
    },
  };
}
