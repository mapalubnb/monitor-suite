const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// Large fields are immutable blobs. Publish their references and the small
// cursor/outbox fields together with one atomic manifest rename.
function readSnapshot(file, { fields, maxBytes = Infinity } = {}) {
  for (let attempt = 0; ; attempt++) {
    const raw = fs.readFileSync(file, 'utf8');
    let remaining = maxBytes - Buffer.byteLength(raw);
    if (remaining < 0) throw Error('快照超过容量限制');
    const data = JSON.parse(raw);
    try {
      for (const [key, digest] of Object.entries(data._snapshotFields || {})) {
        if (fields && !fields.has(key)) continue;
        if (!/^[a-f0-9]{64}$/.test(digest) || key === '__proto__') throw new Error('无效快照引用');
        const source = path.join(file + '.parts', digest + '.json');
        if (Number.isFinite(remaining) && (remaining -= fs.statSync(source).size) < 0) throw Error('快照分片超过容量限制');
        const content = fs.readFileSync(source, 'utf8');
        if (createHash('sha256').update(content).digest('hex') !== digest) throw new Error('快照内容校验失败：' + key);
        data[key] = JSON.parse(content);
      }
      delete data._snapshotFields;
      return data;
    } catch (error) {
      if (attempt >= 1 || fs.readFileSync(file, 'utf8') === raw) throw error;
    }
  }
}

function createSnapshotStore(file, { threshold = 65536, now = Date.now, shardKeys = null } = {}) {
  const directory = file + '.parts';
  let manifest = null, lastContent = '', lastGc = 0;
  const encoded = new Map();
  const written = new Set();
  const retired = new Map();
  function publish(next) {
    const content = JSON.stringify(next);
    if (content === lastContent) return false;
    const previous = manifest || (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
    fs.writeFileSync(file + '.tmp', content, 'utf8');
    fs.renameSync(file + '.tmp', file);
    manifest = next;
    lastContent = content;
    const current = new Set(Object.values(next._snapshotFields || {}));
    for (const digest of Object.values(previous._snapshotFields || {})) {
      if (current.has(digest)) continue;
      retired.set(digest, now());
      try { const date = new Date(now()); fs.utimesSync(path.join(directory, digest + '.json'), date, date); } catch {}
    }
    if (now() - lastGc > 60_000) {
      lastGc = now();
      // A reader may have opened the previous manifest just before rename.
      // Give it two minutes, and never collect a currently referenced blob.
      const keep = new Set(Object.values(next._snapshotFields || {}));
      try {
        for (const entry of fs.readdirSync(directory)) {
          const digest = entry.replace(/\.json$/, '');
          if (!/^[a-f0-9]{64}\.json$/.test(entry) || keep.has(digest)) continue;
          const target = path.join(directory, entry);
          if (now() - Math.max(fs.statSync(target).mtimeMs, retired.get(digest) || 0) > 120_000) {
            fs.unlinkSync(target); written.delete(digest); retired.delete(digest);
          }
        }
      } catch { /* Garbage collection must not turn a committed write into a failure. */ }
    }
    return true;
  }
  function put(next, key, json) {
    if (key === '_snapshotFields') return;
    delete next._snapshotFields[key];
    delete next[key];
    if (json === undefined) return;
    let cached = encoded.get(key);
    if (cached?.json !== json) {
      if ((shardKeys && !shardKeys.has(key)) || Buffer.byteLength(json) < threshold) {
        // Small unchanged fields already have an immutable parsed value in
        // the last published manifest. Never cache a mutable caller object.
        const value = JSON.parse(json);
        next[key] = value;
        if (json.length >= 512) encoded.set(key, { json, value });
        else encoded.delete(key);
        return;
      }
      cached = { json, digest: createHash('sha256').update(json).digest('hex') };
      encoded.set(key, cached);
    }
    if (!cached.digest) { next[key] = cached.value; return; }
    const blob = path.join(directory, cached.digest + '.json');
    if (!written.has(cached.digest)) {
      fs.mkdirSync(directory, { recursive: true });
      if (!fs.existsSync(blob)) {
        fs.writeFileSync(blob + '.tmp', json, 'utf8');
        fs.renameSync(blob + '.tmp', blob);
      }
      written.add(cached.digest);
    }
    next._snapshotFields[key] = cached.digest;
  }
  return {
    read: () => readSnapshot(file),
    write(data, encode = (_key, value) => JSON.stringify(value)) {
      const next = { _snapshotFields: {} };
      for (const [key, value] of Object.entries(data)) put(next, key, encode(key, value));
      for (const key of encoded.keys()) if (!(key in data)) encoded.delete(key);
      return publish(next);
    },
    update(fields, onChange = {}) {
      if (!manifest) {
        manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        // Migrate the old monolithic file before a partial update.
        if (!manifest._snapshotFields) this.write(manifest);
      }
      const next = { ...manifest, _snapshotFields: { ...manifest._snapshotFields } };
      let changed = false;
      for (const [key, value] of Object.entries(fields)) {
        put(next, key, JSON.stringify(value));
        if (next[key] !== manifest[key] || next._snapshotFields[key] !== manifest._snapshotFields[key]) changed = true;
      }
      if (!changed) return false;
      for (const [key, value] of Object.entries(onChange)) put(next, key, JSON.stringify(value));
      return publish(next);
    },
  };
}
// Status panels never consume the raw asset store, static search index or
// historical evidence. Read the same set for the CLI and the bot.
const statusFields = {
  flap: new Set(['pages', 'vaultFactories', 'registryMonitor', 'lastCheck']),
  fourmeme: new Set(['poolConfig', 'frontendPages', 'apiStructure', 'openFourTemplates', 'openFourModules',
    'githubSha', 'githubMonitor', 'githubRepos', 'contractFingerprints', 'onchainParams', 'lastCheck',
    'chainActorMonitor', 'chainActorHistory', 'fourmemeSafe', 'fourmemeAddresses', '_frontendPendingRoutes',
    '_frontendIgnoredRoutes', '_frontendRouteApprovals', '_frontendRendered', '_notificationOutbox']),
};
function readStatusSnapshot(file, service) {
  return readSnapshot(file, { fields: statusFields[service] });
}

// One writer and one active file per service. Keep cursor and delivery data inline.
function createHistoryWriter(key) {
  let current;
  return (file, state) => {
    if (file !== current?.file) current = { file, store: createSnapshotStore(file, { shardKeys: new Set([key]) }) };
    return current.store.write(state);
  };
}
module.exports = { readSnapshot, readStatusSnapshot, createSnapshotStore, createHistoryWriter };
