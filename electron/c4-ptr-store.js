const { DatabaseSync } = require('node:sqlite');

class PtrStore {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS fleet (
        profile TEXT NOT NULL, address TEXT NOT NULL, cursor TEXT, label TEXT,
        PRIMARY KEY (profile, address)
      );
      CREATE TABLE IF NOT EXISTS chain_transaction (
        profile TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL,
        block_index INTEGER, response_text TEXT NOT NULL, decoded TEXT NOT NULL,
        published INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (profile, signature)
      );
      CREATE INDEX IF NOT EXISTS chain_transaction_slot ON chain_transaction(profile, slot);
      CREATE TABLE IF NOT EXISTS sync (profile TEXT PRIMARY KEY, checked_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recent_fleet_role (
        profile TEXT NOT NULL, address TEXT NOT NULL, snapshot TEXT NOT NULL,
        PRIMARY KEY (profile, address)
      );
      CREATE TABLE IF NOT EXISTS scan_receipt (
        profile TEXT NOT NULL, recovery_id TEXT NOT NULL, cargo_id INTEGER NOT NULL, quantity TEXT NOT NULL,
        region_id INTEGER, pattern_id INTEGER, rarity TEXT,
        PRIMARY KEY (profile, recovery_id)
      );
      CREATE TABLE IF NOT EXISTS scan_history (
        profile TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL,
        block_index INTEGER, decoded TEXT NOT NULL,
        PRIMARY KEY (profile, signature)
      );
      CREATE TABLE IF NOT EXISTS scan_sync (
        profile TEXT NOT NULL, signal TEXT NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY (profile, signal)
      );
      CREATE TABLE IF NOT EXISTS scan_receipt_observation (
        profile TEXT NOT NULL, witness TEXT NOT NULL, observation TEXT NOT NULL,
        PRIMARY KEY (profile, witness)
      );
      CREATE TABLE IF NOT EXISTS crafting_sync (profile TEXT PRIMARY KEY, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS crafting_collection (
        profile TEXT NOT NULL, id TEXT NOT NULL, collection TEXT NOT NULL,
        PRIMARY KEY (profile, id)
      );
      CREATE TABLE IF NOT EXISTS crafting_baseline (
        profile TEXT NOT NULL, id TEXT NOT NULL, requested_batches TEXT, started_slot INTEGER, started_at TEXT,
        PRIMARY KEY (profile, id)
      );
      CREATE TABLE IF NOT EXISTS crafting_output (
        profile TEXT NOT NULL, id TEXT NOT NULL, output TEXT NOT NULL,
        PRIMARY KEY (profile, id)
      );
      CREATE TABLE IF NOT EXISTS crafting_process_observation (
        profile TEXT NOT NULL, process TEXT NOT NULL, started_at INTEGER NOT NULL,
        slot INTEGER NOT NULL, observation TEXT NOT NULL,
        PRIMARY KEY (profile, process, started_at)
      );
      CREATE TABLE IF NOT EXISTS claim_stake_observation (
        profile TEXT NOT NULL, stake TEXT NOT NULL, observation TEXT NOT NULL,
        PRIMARY KEY (profile, stake)
      );
      CREATE TABLE IF NOT EXISTS claim_stake_processing_pending (
        profile TEXT NOT NULL, stake TEXT NOT NULL, slot INTEGER NOT NULL, interval TEXT NOT NULL,
        PRIMARY KEY (profile, slot, stake)
      );
      CREATE TABLE IF NOT EXISTS claim_stake_processing_output (
        profile TEXT NOT NULL, id TEXT NOT NULL, output TEXT NOT NULL,
        PRIMARY KEY (profile, id)
      );
      CREATE TABLE IF NOT EXISTS claim_stake_consumption (
        profile TEXT NOT NULL, id TEXT NOT NULL, output TEXT NOT NULL,
        PRIMARY KEY (profile, id)
      );
      CREATE TABLE IF NOT EXISTS activity_consumption_observation (
        profile TEXT NOT NULL, source TEXT NOT NULL, account TEXT NOT NULL, observation TEXT NOT NULL,
        PRIMARY KEY (profile, source, account)
      );
      CREATE TABLE IF NOT EXISTS activity_consumption_pending (
        profile TEXT NOT NULL, source TEXT NOT NULL, account TEXT NOT NULL, slot INTEGER NOT NULL, interval TEXT NOT NULL,
        PRIMARY KEY (profile, source, account, slot)
      );
      CREATE TABLE IF NOT EXISTS activity_consumption_evidence (
        profile TEXT NOT NULL, source TEXT NOT NULL, account TEXT NOT NULL, signature TEXT NOT NULL,
        slot INTEGER NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY (profile, source, account, signature)
      );
    `);
    const fleetColumns = this.db.prepare('PRAGMA table_info(fleet)').all();
    if (!fleetColumns.some(column => column.name === 'label')) {
      this.db.exec('ALTER TABLE fleet ADD COLUMN label TEXT');
    }
    const baselineColumns = this.db.prepare('PRAGMA table_info(crafting_baseline)').all();
    if (!baselineColumns.some(column => column.name === 'started_slot')) {
      this.db.exec('ALTER TABLE crafting_baseline ADD COLUMN started_slot INTEGER');
    }
    if (!baselineColumns.some(column => column.name === 'started_at')) {
      this.db.exec('ALTER TABLE crafting_baseline ADD COLUMN started_at TEXT');
    }
    const receiptColumns = this.db.prepare('PRAGMA table_info(scan_receipt)').all();
    if (!receiptColumns.some(column => column.name === 'region_id')) {
      this.db.exec('ALTER TABLE scan_receipt ADD COLUMN region_id INTEGER');
    }
    if (!receiptColumns.some(column => column.name === 'pattern_id')) {
      this.db.exec('ALTER TABLE scan_receipt ADD COLUMN pattern_id INTEGER');
    }
    if (!receiptColumns.some(column => column.name === 'rarity')) {
      this.db.exec('ALTER TABLE scan_receipt ADD COLUMN rarity TEXT');
    }
  }

  write(callback) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      callback();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  rememberFleets(profile, fleets) {
    const insert = this.db.prepare(`
      INSERT INTO fleet (profile, address, label) VALUES (?, ?, ?)
      ON CONFLICT (profile, address) DO UPDATE SET label = COALESCE(excluded.label, fleet.label)
    `);
    this.write(() => {
      for (const { address, label } of fleets) insert.run(profile, address, label ?? null);
    });
  }

  fleets(profile) {
    return this.db.prepare('SELECT address, cursor, label FROM fleet WHERE profile = ? ORDER BY address').all(profile);
  }

  history(profile, includePending = false) {
    return this.db.prepare(`
      SELECT signature, slot, block_index, decoded FROM chain_transaction
      WHERE profile = ? AND (published = 1 OR ?) ORDER BY slot, block_index, signature
    `).all(profile, Number(includePending)).map(row => ({ ...row, decoded: JSON.parse(row.decoded) }));
  }

  signatures(profile) {
    return new Set(this.db.prepare('SELECT signature FROM chain_transaction WHERE profile = ?')
      .all(profile).map(row => row.signature));
  }

  saveTransactions(profile, records) {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO chain_transaction (profile, signature, slot, response_text, decoded)
      VALUES (?, ?, ?, ?, ?)
    `);
    this.write(() => {
      for (const { signature, slot, responseText, decoded } of records) {
        insert.run(profile, signature, slot, responseText, JSON.stringify(decoded));
      }
    });
  }

  saveBlockOrder(profile, slot, signatures) {
    const update = this.db.prepare(`
      UPDATE chain_transaction SET block_index = ? WHERE profile = ? AND slot = ? AND signature = ?
    `);
    const updateScan = this.db.prepare('UPDATE scan_history SET block_index = ? WHERE profile = ? AND slot = ? AND signature = ?');
    this.write(() => {
      signatures.forEach((signature, index) => {
        update.run(index, profile, slot, signature);
        updateScan.run(index, profile, slot, signature);
      });
    });
  }

  finish(profile, cursors, checkedAt) {
    const update = this.db.prepare('UPDATE fleet SET cursor = ? WHERE profile = ? AND address = ?');
    this.write(() => {
      for (const [address, cursor] of cursors) update.run(cursor, profile, address);
      this.db.prepare('UPDATE chain_transaction SET published = 1 WHERE profile = ? AND published = 0').run(profile);
      this.db.prepare('INSERT OR REPLACE INTO sync VALUES (?, ?)').run(profile, checkedAt);
    });
  }

  checkedAt(profile) {
    return this.db.prepare('SELECT checked_at FROM sync WHERE profile = ?').get(profile)?.checked_at ?? null;
  }

  recentRoles(profile) {
    const rows = this.db.prepare('SELECT address, snapshot FROM recent_fleet_role WHERE profile = ?').all(profile);
    return new Map(rows.map(({ address, snapshot }) => [address, JSON.parse(snapshot)]));
  }

  saveRecentRoles(profile, snapshots) {
    const save = this.db.prepare(`
      INSERT INTO recent_fleet_role (profile, address, snapshot) VALUES (?, ?, ?)
      ON CONFLICT (profile, address) DO UPDATE SET snapshot = excluded.snapshot
    `);
    this.write(() => {
      for (const [address, snapshot] of snapshots) save.run(profile, address, JSON.stringify(snapshot));
    });
  }

  scanReceipts(profile) {
    const rows = this.db.prepare('SELECT recovery_id, cargo_id, quantity, region_id, pattern_id, rarity FROM scan_receipt WHERE profile = ?').all(profile);
    return new Map(rows.map(({ recovery_id, cargo_id, quantity, region_id, pattern_id, rarity }) => [
      recovery_id, {
        cargoId: cargo_id, quantity, ...(region_id == null ? {} : { regionId: region_id }),
        ...(pattern_id == null ? {} : { patternId: pattern_id }), ...(rarity == null ? {} : { rarity }),
      },
    ]));
  }

  saveScanReceipts(profile, receipts) {
    const insert = this.db.prepare(`
      INSERT INTO scan_receipt (profile, recovery_id, cargo_id, quantity, region_id, pattern_id, rarity) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (profile, recovery_id) DO UPDATE SET
        region_id = COALESCE(scan_receipt.region_id, excluded.region_id),
        pattern_id = COALESCE(scan_receipt.pattern_id, excluded.pattern_id),
        rarity = COALESCE(scan_receipt.rarity, excluded.rarity)
    `);
    this.write(() => {
      for (const [id, { cargoId, quantity, regionId, patternId, rarity }] of receipts) {
        insert.run(profile, id, cargoId, quantity, regionId ?? null, patternId ?? null, rarity ?? null);
      }
    });
  }

  scanReceiptObservations(profile) {
    return new Map(this.db.prepare('SELECT witness, observation FROM scan_receipt_observation WHERE profile = ?').all(profile)
      .map(row => [row.witness, JSON.parse(row.observation)]));
  }

  saveScanReceiptObservation(profile, witness, observation) {
    return this.db.prepare(`
      INSERT INTO scan_receipt_observation VALUES (?, ?, ?)
      ON CONFLICT (profile, witness) DO UPDATE SET observation = excluded.observation
      WHERE json_extract(scan_receipt_observation.observation, '$.xpAwarded') IS NULL
        AND json_extract(excluded.observation, '$.xpAwarded') IS NOT NULL
    `)
      .run(profile, witness, JSON.stringify(observation)).changes > 0;
  }

  scanSyncStates(profile) {
    return new Map(this.db.prepare('SELECT signal, state FROM scan_sync WHERE profile = ?').all(profile)
      .map(row => [row.signal, JSON.parse(row.state)]));
  }

  scanHistory(profile) {
    return this.db.prepare('SELECT signature, slot, block_index, decoded FROM scan_history WHERE profile = ?').all(profile)
      .map(row => ({ ...row, decoded: JSON.parse(row.decoded) }));
  }

  saveScanPage(profile, signal, state, records) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO scan_history VALUES (?, ?, ?, NULL, ?)');
    this.write(() => {
      for (const { signature, slot, decoded } of records) insert.run(profile, signature, slot, JSON.stringify(decoded));
      this.db.prepare('INSERT OR REPLACE INTO scan_sync VALUES (?, ?, ?)').run(profile, signal, JSON.stringify(state));
    });
  }

  findTransactions(profile, signatures) {
    if (!signatures.length) return [];
    return this.db.prepare(`
      SELECT signature, slot, block_index, decoded FROM chain_transaction
      WHERE profile = ? AND signature IN (${signatures.map(() => '?').join(', ')})
    `).all(profile, ...signatures).map(row => ({ ...row, decoded: JSON.parse(row.decoded) }));
  }

  findScanTransactions(profile, signatures) {
    const archived = this.findTransactions(profile, signatures);
    const known = new Set(archived.map(row => row.signature));
    const missing = signatures.filter(signature => !known.has(signature));
    if (!missing.length) return archived;
    const cached = this.db.prepare(`
      SELECT signature, slot, block_index, decoded FROM scan_history
      WHERE profile = ? AND signature IN (${missing.map(() => '?').join(', ')})
    `).all(profile, ...missing).map(row => ({ ...row, decoded: JSON.parse(row.decoded) }));
    return [...archived, ...cached];
  }

  craftingState(profile) {
    const row = this.db.prepare('SELECT state FROM crafting_sync WHERE profile = ?').get(profile);
    return row && JSON.parse(row.state);
  }

  claimStakeObservation(profile, stake) {
    const row = this.db.prepare('SELECT observation FROM claim_stake_observation WHERE profile = ? AND stake = ?')
      .get(profile, stake);
    return row && JSON.parse(row.observation);
  }

  saveClaimStakeObservation(profile, observation, interval) {
    this.write(() => {
      this.db.prepare('INSERT OR REPLACE INTO claim_stake_observation VALUES (?, ?, ?)')
        .run(profile, observation.key, JSON.stringify(observation));
      if (interval) this.db.prepare('INSERT OR IGNORE INTO claim_stake_processing_pending VALUES (?, ?, ?, ?)')
        .run(profile, observation.key, observation.slot, JSON.stringify(interval));
    });
  }

  pendingClaimStakeIntervals(profile, limit) {
    return this.db.prepare('SELECT interval FROM claim_stake_processing_pending WHERE profile = ? ORDER BY slot, stake LIMIT ?')
      .all(profile, limit).map(row => JSON.parse(row.interval));
  }

  resolveClaimStakeInterval(profile, observation, outputs) {
    const insertOutput = this.db.prepare('INSERT OR IGNORE INTO claim_stake_processing_output VALUES (?, ?, ?)');
    const insertConsumption = this.db.prepare('INSERT OR IGNORE INTO claim_stake_consumption VALUES (?, ?, ?)');
    this.write(() => {
      for (const output of outputs) {
        const insert = output.kind === 'consumption' ? insertConsumption : insertOutput;
        insert.run(profile, output.id, JSON.stringify(output));
      }
      this.db.prepare('DELETE FROM claim_stake_processing_pending WHERE profile = ? AND stake = ? AND slot = ?')
        .run(profile, observation.key, observation.slot);
    });
  }

  claimStakeResources(profile, kind) {
    const query = kind === 'consumption'
      ? 'SELECT output FROM claim_stake_consumption WHERE profile = ?'
      : 'SELECT output FROM claim_stake_processing_output WHERE profile = ?';
    return this.db.prepare(query).all(profile).map(row => JSON.parse(row.output));
  }

  consumptionObservation(profile, source, account) {
    const row = this.db.prepare('SELECT observation FROM activity_consumption_observation WHERE profile = ? AND source = ? AND account = ?')
      .get(profile, source, account);
    return row && JSON.parse(row.observation);
  }

  saveConsumptionObservation(profile, after, interval) {
    this.write(() => {
      this.db.prepare('INSERT OR REPLACE INTO activity_consumption_observation VALUES (?, ?, ?, ?)')
        .run(profile, after.source, after.key, JSON.stringify(after));
      if (interval) this.db.prepare('INSERT OR IGNORE INTO activity_consumption_pending VALUES (?, ?, ?, ?, ?)')
        .run(profile, after.source, after.key, after.slot, JSON.stringify(interval));
    });
  }

  pendingConsumptionIntervals(profile, limit) {
    return this.db.prepare('SELECT interval FROM activity_consumption_pending WHERE profile = ? ORDER BY slot, source, account LIMIT ?')
      .all(profile, limit).map(row => JSON.parse(row.interval));
  }

  consumptionTransaction(profile, signature) {
    const row = this.db.prepare('SELECT decoded FROM chain_transaction WHERE profile = ? AND signature = ?').get(profile, signature);
    return row && JSON.parse(row.decoded);
  }

  finishConsumptionInterval(profile, after, record) {
    const first = Array.isArray(record) ? record[0] : record;
    this.write(() => {
      if (first) this.db.prepare('INSERT OR IGNORE INTO activity_consumption_evidence VALUES (?, ?, ?, ?, ?, ?)')
        .run(profile, after.source, after.key, first.signature, first.slot, JSON.stringify(record));
      this.db.prepare('DELETE FROM activity_consumption_pending WHERE profile = ? AND source = ? AND account = ? AND slot = ?')
        .run(profile, after.source, after.key, after.slot);
    });
  }

  consumptionEvidence(profile) {
    return this.db.prepare('SELECT record FROM activity_consumption_evidence WHERE profile = ? ORDER BY slot')
      .all(profile).flatMap(row => JSON.parse(row.record));
  }

  craftingCollections(profile) {
    return this.db.prepare('SELECT collection FROM crafting_collection WHERE profile = ?').all(profile)
      .map(row => JSON.parse(row.collection));
  }

  updateCraftingCollection(profile, row) {
    this.db.prepare('UPDATE crafting_collection SET collection = ? WHERE profile = ? AND id = ?')
      .run(JSON.stringify(row), profile, row.id);
  }

  saveCraftingProcessObservation(profile, observation) {
    this.db.prepare(`
      INSERT INTO crafting_process_observation VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (profile, process, started_at) DO UPDATE SET slot = excluded.slot, observation = excluded.observation
      WHERE excluded.slot < crafting_process_observation.slot
    `).run(profile, observation.process, observation.startedAt, observation.slot, JSON.stringify(observation));
  }

  craftingProcessObservations(profile) {
    return this.db.prepare('SELECT observation FROM crafting_process_observation WHERE profile = ?')
      .all(profile).map(row => JSON.parse(row.observation));
  }

  craftingBaseline(profile) {
    const rows = this.db.prepare('SELECT id, requested_batches, started_slot, started_at FROM crafting_baseline WHERE profile = ?').all(profile);
    return new Map(rows.map(row => [row.id, {
      quantity: row.requested_batches, startedSlot: row.started_slot, startedAt: row.started_at,
    }]));
  }

  saveCraftingBaseline(profile, rows) {
    const insert = this.db.prepare(`
      INSERT INTO crafting_baseline (profile, id, requested_batches, started_slot, started_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (profile, id) DO UPDATE SET
        requested_batches = excluded.requested_batches, started_slot = excluded.started_slot, started_at = excluded.started_at
    `);
    this.write(() => {
      for (const { id, quantity, startedSlot, startedAt = null } of rows) {
        insert.run(profile, id, quantity, startedSlot, startedAt);
      }
    });
  }

  craftingOutputs(profile) {
    return this.db.prepare('SELECT output FROM crafting_output WHERE profile = ?')
      .all(profile).map(row => JSON.parse(row.output));
  }

  saveCraftingOutputs(profile, outputs) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO crafting_output VALUES (?, ?, ?)');
    this.write(() => {
      for (const output of outputs) insert.run(profile, output.id, JSON.stringify(output));
    });
  }

  saveCraftingPage(profile, state, collections) {
    const insert = this.db.prepare('INSERT OR IGNORE INTO crafting_collection VALUES (?, ?, ?)');
    this.write(() => {
      for (const collection of collections) insert.run(profile, collection.id, JSON.stringify(collection));
      this.db.prepare('INSERT OR REPLACE INTO crafting_sync VALUES (?, ?)').run(profile, JSON.stringify(state));
    });
  }

  close() {
    this.db.close();
  }
}

module.exports = { PtrStore };
