const stores = [
  { table: 'kv', key: 'key', value: 'value', type: 'TEXT' },
  { table: 'bin_data', key: 'id', value: 'data', type: 'BLOB' },
];

function createStore(sqlite, { key, value, type }, table) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      ${key} TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT '',
      ${value} ${type},
      PRIMARY KEY (user_id, ${key})
    )
  `);
}

function legacyStores(sqlite) {
  return stores.flatMap(store => {
    const columns = sqlite.pragma(`table_info(${store.table})`);
    if (!columns.length) return [];
    const primaryKey = columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name);
    if (primaryKey.length === 2 && primaryKey[0] === 'user_id' && primaryKey[1] === store.key) return [];
    return [{ ...store, userColumn: columns.some(column => column.name === 'user_id') ? 'user_id' : "''" }];
  });
}

export function initializeOwnerStorage(sqlite, backup) {
  const legacy = legacyStores(sqlite);
  if (legacy.length) {
    // VACUUM INTO in production captures a consistent snapshot, including the WAL.
    // If the backup fails, the migration has not started.
    backup();
  }
  sqlite.transaction(() => {
    // Recheck after acquiring the write lock in case another process migrated first.
    for (const store of legacyStores(sqlite)) {
      if (!legacy.length) throw new Error('Owner storage changed before backup');
      const { table, key, userColumn, value } = store;
      const migratedTable = `${table}_owner_v2`;
      createStore(sqlite, store, migratedTable);
      const source = `SELECT ${key}, ${userColumn}, ${value} FROM ${table}`;
      const target = `SELECT ${key}, user_id, ${value} FROM ${migratedTable}`;
      sqlite.exec(`INSERT INTO ${migratedTable} (${key}, user_id, ${value}) ${source}`);
      const rowCounts = sqlite.prepare(`SELECT (SELECT COUNT(*) FROM ${table}) AS before, (SELECT COUNT(*) FROM ${migratedTable}) AS after`).get();
      const differences = sqlite.prepare(`SELECT 1 FROM (${source} EXCEPT ${target}) LIMIT 1`).get();
      if (rowCounts.before !== rowCounts.after || differences) {
        throw new Error(`Owner storage verification failed for ${table}`);
      }
      sqlite.exec(`DROP TABLE ${table}; ALTER TABLE ${migratedTable} RENAME TO ${table}`);
    }
    for (const store of stores) createStore(sqlite, store, store.table);
  }).immediate();
}
