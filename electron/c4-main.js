const { app, BrowserWindow, ipcMain, Menu, dialog, shell, safeStorage } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { checkForC4Updates, installC4Update, LATEST_RELEASE_PAGE } = require('./c4-update');

// Use the actual Starbased renderer, with no legacy data services running.
app.setName('My Star Atlas C4');
app.setAppUserModelId('com.aephia.mystaratlas.c4');
app.setPath('userData', path.join(app.getPath('appData'), 'my-star-atlas-c4'));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win;
  app.on('second-instance', () => { win?.show(); win?.focus(); });
  app.whenReady().then(() => {
    const page = pathToFileURL(path.join(__dirname, 'renderer.html')).href;
    function handle(name, fn) {
      ipcMain.handle(name, (event, ...args) => {
        if (event.sender !== win.webContents || event.senderFrame.url !== page) throw Error('Untrusted sender');
        return fn(...args);
      });
    }
    const { createSessionCache } = require('./c4-session-cache');
    handle('app:get-profile-name', () => 'C4');
    handle('app:get-version', () => require('../package.json').version);
    const { createSecureSettingsStore } = require('./secure-settings');
    const { createC4Settings } = require('./c4-settings');
    const settings = createC4Settings(createSecureSettingsStore({
      filePath: path.join(app.getPath('userData'), 'c4-settings.encrypted.json'),
      encryptString: value => {
        if (!safeStorage.isEncryptionAvailable()) throw Error('OS credential encryption is unavailable; settings were not saved.');
        return safeStorage.encryptString(value);
      },
      decryptString: value => safeStorage.decryptString(value),
    }));
    handle('settings:get', () => settings.get());
    let ptrStore, ptrSyncPromise, referencePromise;
    let ptrSync, stopping = false;
    async function watchProductionAccounts(saved) {
      const profile = saved.playerProfiles?.[saved.faction];
      if (stopping || (!profile && !ptrSyncPromise)) return;
      const ptr = await getPtrSync();
      if (!stopping) ptr.watchProductionAccounts(profile);
    }
    const watchReceipts = saved => watchProductionAccounts(saved).catch(() => {});
    handle('settings:save', async input => {
      const saved = await settings.save(input);
      void watchReceipts(saved);
      void captureInventories();
      return saved;
    });
    void settings.get().then(watchReceipts).catch(() => {});
    app.on('will-quit', () => {
      stopping = true;
      ptrSync?.dispose();
      ptrStore?.close();
      void referencePromise?.then(references => references.dispose()).catch(() => {});
    });
    function getPtrSync() {
      ptrSyncPromise ??= import('./c4-ptr-sync.mjs').then(({ createPtrSync }) => {
        const { PtrStore } = require('./c4-ptr-store');
        ptrStore = new PtrStore(path.join(app.getPath('userData'), 'ptr32-onchain.sqlite'));
        return (ptrSync = createPtrSync(ptrStore, {
          loadClaimStakeBuildingCatalog: async () => (await getReferenceData()).loadClaimStakeBuildingCatalog(),
        }));
      }).catch(error => { ptrSyncPromise = undefined; throw error; });
      return ptrSyncPromise;
    }
    function getReferenceData() {
      referencePromise ??= import('./c4-mining-geography.mjs').then(module => module.createMiningReferenceData())
        .catch(error => { referencePromise = undefined; throw error; });
      return referencePromise;
    }
    handle('c4:ptr-transactions', async (sync = false) => {
      const saved = await settings.get();
      const profile = saved.playerProfiles?.[saved.faction];
      if (!profile) return { error: 'Configure a player profile for this faction in Settings.' };
      try {
        const ptrSync = await getPtrSync();
        let imported = null;
        let syncError = null;
        if (sync === true) {
          try { imported = await ptrSync.sync(profile); }
          catch (error) { syncError = error.message; }
        }
        return { ...ptrSync.read(profile), imported, syncError };
      } catch (error) {
        return { error: error.message };
      }
    });
    handle('c4:ptr-explorer', async signature => {
      const { ptrExplorerUrl } = await import('./c4-ptr-sync.mjs');
      return shell.openExternal(ptrExplorerUrl(signature));
    });
    const { DatabaseSync } = require('node:sqlite');
    const { createFleetHistory } = require('./c4-fleet-history');
    const { createStarbaseInventory } = require('./c4-starbase-inventory');
    const { createInventoryCollectorSync } = require('./c4-inventory-collector-sync');
    const { currentFleetRole } = require('./c4-fleet-activity');
    const { loadFleets } = require('./c4-fleets');
    const snapshots = new DatabaseSync(path.join(app.getPath('userData'), 'fleet-snapshots.sqlite'));
    const fleetHistory = createFleetHistory(snapshots);
    const starbaseInventory = createStarbaseInventory(snapshots);
    const inventoryCollector = createInventoryCollectorSync(starbaseInventory);
    const accountCache = createSessionCache(snapshots);
    const accountCacheKey = (kind, faction, profile) => JSON.stringify(['zink-ptr', kind, faction, profile]);
    const inventoryKey = (faction, profile) => accountCacheKey('starbase-inventory', faction, profile);
    const loadInventory = async profile => (await getReferenceData()).loadStarbaseInventory(profile);
    let inventoryCapture;
    function captureInventories() {
      if (stopping || inventoryCapture) return inventoryCapture;
      inventoryCapture = settings.getInventoryConfig().then(async saved => {
        if (stopping) return;
        await Promise.all(Object.entries(saved.playerProfiles ?? {}).filter(([, profile]) => profile)
          .map(async ([faction, profile]) => {
            const key = inventoryKey(faction, profile);
            await Promise.all([
              inventoryCollector.sync(key, profile, saved.collector),
              Promise.resolve(starbaseInventory.capture(key, () => loadInventory(profile),
                { maxAgeMs: 60 * 60_000 })).catch(error => console.warn('Inventory snapshot failed:', error.message)),
            ]);
          }));
      }).catch(error => console.warn('Inventory snapshots unavailable:', error.message))
        .finally(() => { inventoryCapture = null; });
      return inventoryCapture;
    }
    const inventoryTimer = setInterval(captureInventories, 5 * 60_000);
    inventoryTimer.unref();
    app.on('will-quit', () => {
      clearInterval(inventoryTimer);
      inventoryCollector.dispose();
      starbaseInventory.dispose();
      snapshots.close();
    });
    void captureInventories();
    const readFleet = (faction, profile, force = false) => accountCache.get(
      accountCacheKey('fleets', faction, profile), async () => {
        const result = await loadFleets(profile);
        try {
          fleetHistory.record(faction, profile, result);
        } catch (error) {
          console.warn('Unable to save C4 fleet observations:', error);
        }
        return result;
      }, force);
    const readClaimStakes = (faction, profile, force = false) => accountCache.get(
      accountCacheKey('claim-stakes', faction, profile),
      async () => (await getReferenceData()).loadClaimStakes(profile), force);
    function profileFor(saved, faction) {
      const selected = ['MUD', 'ONI', 'USTUR'].includes(faction) ? faction : saved.faction;
      return { faction: selected, profile: saved.playerProfiles?.[selected] };
    }
    handle('inventory:daily', async (options = {}) => {
      const saved = await settings.getInventoryConfig();
      const { faction, profile } = profileFor(saved, options.faction);
      if (!profile) return { ok: false, error: 'Configure a C4 player profile in Settings.' };
      const key = inventoryKey(faction, profile);
      const force = options.force === true;
      const collector = await inventoryCollector.sync(key, profile, saved.collector, { force });
      if (stopping) return { ok: false, error: 'Inventory is shutting down.' };
      return {
        ...await starbaseInventory.read(key, () => loadInventory(profile), {
          faction, starbase: options.starbase, period: options.period, capture: options.capture !== false, force,
        }),
        collector,
      };
    });
    handle('claim-stakes:list', async (options = {}) => {
      const { faction, profile } = profileFor(await settings.get(), options.faction);
      if (!profile) return { ok: false, error: 'Configure a C4 player profile' };
      const snapshot = await readClaimStakes(faction, profile, options.force === true);
      const needsColumns = snapshot.ok && snapshot.stakes.some(stake =>
        stake.cargoUsed === undefined || stake.fuelCapacity === undefined || stake.regionLabel === undefined);
      if (needsColumns && options.refreshColumns === true && !options.force) {
        return readClaimStakes(faction, profile, true);
      }
      return { ...snapshot, needsColumns: needsColumns && !options.force };
    });
    async function readCrafting({ profile }, options, mode = 'charts') {
      if (!profile) return { error: 'Configure a C4 player profile in Settings.' };
      const [ptr, references] = await Promise.all([getPtrSync(), getReferenceData()]);
      if (!options.backfill && mode === 'charts') void ptr.captureCraftingProcesses(profile, { force: options.force === true });
      const report = await ptr.readCraftingActivity(profile, references.loadCraftingBudget, {
        force: options.force === true, backfill: options.backfill === true,
      });
      const { resolveCraftingInputs, resolveCraftingUnits } = await import('./c4-crafting-output.mjs');
      const { collections, ...history } = report;
      const [{ requested, baselinePending, baselineWarning }, processing] = await Promise.all([
        ptr.readCraftingBaseline(profile, collections),
        mode === 'charts' ? ptr.readClaimStakeResources(profile, references.loadClaimStakeBuildingCatalog, {
          force: options.force === true,
        }).catch(error => ({ rows: [], warning: error.message })) : null,
      ]);
      if (mode === 'consumption') {
        const datedStarts = requested.filter(row => row.startedAt);
        const definitions = await references.loadCraftingRecipes([...new Set(datedStarts.map(row => row.recipe))]);
        const inputs = resolveCraftingInputs(datedStarts, definitions);
        const knownInputs = new Set(inputs.map(row => row.id));
        const unresolvedSources = [...new Set(collections.filter(row => row.closed !== false && !knownInputs.has(row.id))
          .map(row => row.source))];
        const geography = await references.loadSystemGeography(inputs);
        const craftingJobs = options.assetFlow === true ? {
          inputs,
          outputs: resolveCraftingUnits(datedStarts, definitions, { includeItems: true }),
        } : undefined;
        return { ...history, inputs, unresolvedSources, baselinePending, baselineWarning, geography, craftingJobs };
      }
      const definitions = await references.loadCraftingRecipes([...new Set(requested.map(row => row.recipe))]);
      const baselines = resolveCraftingUnits(requested, definitions, { includeItems: mode === 'production' });
      const knownBaselines = new Set(baselines.map(row => row.id));
      const baselineUnavailable = collections.filter(row => row.closed !== false && !knownBaselines.has(row.id))
        .map(({ time, source, system, recipe }) => ({ time, source, system, recipe }));
      const processingRows = processing?.rows.filter(row => row.source === 'processing') ?? [];
      const [geography, planets, resources] = await Promise.all([
        references.loadSystemGeography([...collections, ...processingRows]),
        references.loadPlanetLabels(processingRows),
        processingRows.some(row => !row.recipeName) ? references.loadResources() : {},
      ]);
      return {
        ...history, baselines, baselineUnavailable, baselinePending, baselineWarning, geography,
        processing: processing && { ...processing, planets, rows: processingRows.map(row => ({
          ...row, recipeName: row.recipeName ?? resources[row.cargoId] ?? `Cargo #${row.cargoId}`,
        })) },
      };
    }
    handle('crafting:daily', async (options = {}) =>
      readCrafting(profileFor(await settings.get(), options.faction), options));
    handle('fleet:list', async (options = {}) => {
      const { faction, profile } = profileFor(await settings.get(), options.faction);
      if (!profile) return { ok: false, error: 'Configure a C4 player profile' };
      const force = options.force === true || options.trigger === 'manual';
      const result = await readFleet(faction, profile, force);
      if (!result.ok || !result.fleets.length) return result;
      const ptr = await getPtrSync();
      const { fleetRoleCheckDue, mostRecentFleetRole } = await import('./c4-recent-fleet-roles.mjs');
      const refreshRoles = options.refreshRoles === true || force;
      const activity = refreshRoles ? await ptr.readActivity(profile).catch(() => null) : ptr.cachedActivity(profile);
      const archivedRoles = activity?.roles ?? new Map();
      const { snapshots, failed } = await ptr.recentFleetRoles(profile, result.fleets, archivedRoles, { refresh: refreshRoles, force });
      const timestamps = result.fleets.map(fleet => snapshots.get(fleet.key)?.checkedAt).filter(Boolean).sort();
      const roleWarning = failed.length
        ? `Recent role refresh incomplete for ${failed.map(item => item.fleet).join(', ')}. ${failed[0].error}`
        : null;
      return {
        ...result, roleWarning, rolesCheckedAt: timestamps.at(-1), archivedRolesCheckedAt: activity?.checkedAt,
        rolesNeedRefresh: !refreshRoles &&
          (!activity || result.fleets.some(fleet => fleetRoleCheckDue(snapshots.get(fleet.key)))),
        fleets: result.fleets.map(fleet => {
          const evidence = mostRecentFleetRole(snapshots.get(fleet.key), archivedRoles.get(fleet.key));
          const roleEvidence = currentFleetRole(fleet, evidence);
          return { ...fleet, role: roleEvidence?.role ?? 'Unclassified', roleEvidence };
        }),
      };
    });
    const installUpdates = process.platform === 'win32' && !app.isPackaged;
    const currentVersion = require('../package.json').version;
    let updating = false;
    handle('updates:check', async () => ({
      ...await checkForC4Updates(currentVersion), opensReleasePage: !installUpdates,
    }));
    handle('updates:download-and-restart', async expectedVersion => {
      if (!installUpdates) {
        await shell.openExternal(LATEST_RELEASE_PAGE);
        return { opened: true };
      }
      if (updating) throw new Error('An update is already in progress.');
      updating = true;
      const appRoot = app.getAppPath();
      try {
        const result = await installC4Update({ appRoot, currentVersion, expectedVersion });
        app.relaunch({ execPath: process.execPath, args: [appRoot] });
        setImmediate(() => app.quit());
        return result;
      } catch (error) {
        updating = false;
        throw error;
      }
    });
    handle('rpc-limiter:get-status', () => ({ active: false }));
    handle('diagnostic:earnings-renderer', () => ({ ok: true }));
    async function readMiningHistory(profile, force) {
      const ptr = await getPtrSync();
      let warning;
      try { await ptr.sync(profile, { force }); }
      catch (error) { warning = 'Fleet sync interrupted. ' + error.message; }
      try {
        return { history: await ptr.readHistory(profile), warning };
      } catch (error) {
        return { history: null, warning: 'Fleet history unavailable. ' + error.message };
      }
    }
    async function readMining({ faction, profile }, options, kind, forProduction = false) {
      if (!profile) return { ok: false, error: 'Configure a C4 player profile' };
      try {
        const [{ history, warning }, claimStakes, references, stakeExtraction] = await Promise.all([
          readMiningHistory(profile, options.force === true),
          readClaimStakes(faction, profile, options.force === true)
            .catch(error => ({ ok: false, error: error.message })),
          getReferenceData(),
          kind === 'production' && !forProduction
            ? readStakeResources(profile, options.force === true, 'production', 'extraction')
              .catch(error => ({ warning: error.message }))
            : null,
        ]);
        const report = await require('./c4-mining-report').miningReport(history ?? { transactions: [] }, kind, references, {
          findFleetComposition: forProduction ? undefined : entry => fleetHistory.findBeforeTransfer(faction, profile, entry),
          claimStakes,
          includeClaimStakeDeliveries: false,
        });
        if (stakeExtraction) report.stakeExtraction = stakeExtraction;
        report.identity = JSON.stringify(['zink-ptr', faction, profile]);
        if (warning) report.warning = history ? warning + ' ' + report.warning : warning;
        report.historyUnavailable = !history;
        report.syncWarning = warning;
        return report;
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }
    for (const [channel, kind] of [['mining:daily', 'production'], ['consumption:mining', 'consumption']]) {
      handle(channel, async (options = {}) => readMining(profileFor(await settings.get(), options.faction), options, kind));
    }
    const { scanningReport } = require('./c4-scanning-report');
    async function readScanning({ profile }, options, includeLoot, forProduction = false) {
      if (!profile) return { ok: false, error: 'Configure a C4 player profile' };
      try {
        const ptr = await getPtrSync();
        const activity = await ptr.readScanningActivity(profile, {
          force: options.force === true, backfill: options.backfill === true,
        });
        let receipts, resources, xpAwards, patternNames, scanRegions;
        if (includeLoot) {
          receipts = await ptr.readScanReceipts(profile, activity.scans, activity.awards);
          if (!forProduction) xpAwards = ptr.readScanXp(profile, activity.awards);
          const hasPatterns = !forProduction && (activity.scans.some(scan => scan.patternId != null) || receipts.size > 0);
          // Production still needs the loot-profile map for older receipts without a region.
          const loadRegions = forProduction ? receipts.size > 0 : activity.scans.length > 0;
          if (receipts.size || hasPatterns || loadRegions) {
            const references = await getReferenceData().catch(() => null);
            [resources, patternNames, scanRegions] = await Promise.all([
              receipts.size ? references?.loadResources() : undefined,
              hasPatterns ? references?.loadScanPatterns() : undefined,
              loadRegions ? references?.loadScanRegions().catch(() => undefined) : undefined,
            ]);
          }
        }
        const now = Date.now();
        const report = scanningReport({ ...activity, ...scanRegions, receipts, resources, xpAwards, patternNames },
          options.fleetFilter, now, options.period, options);
        const coverage = [...activity.scanSync.states.values()];
        const incomplete = coverage.some(state => state.newerBefore ||
          (!state.launchHistory && (state.oldestAt == null || state.oldestAt > report.cutoff)));
        const needsBackfill = Boolean(activity.scanSync.failures || coverage.some(state => state.newerBefore || !state.launchHistory));
        const retryBackfill = Boolean(activity.scanSync.failures);
        const warning = retryBackfill ? 'Scan history import paused. Retrying automatically.'
          : incomplete ? 'Importing earlier scans automatically. Totals are partial.' : null;
        return { ...report, warning, needsBackfill, retryBackfill, lootCapture: ptr.scanReceiptStatus() };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }
    handle('sdu:daily', async (options = {}) => readScanning(profileFor(await settings.get(), options.faction), options, true));
    handle('consumption:scanning', async (options = {}) => readScanning(profileFor(await settings.get(), options.faction), options, false));
    const { productionReport, consumptionReport, claimStakeRateReport } = require('./c4-production-report');
    const readRawMaterialIds = () => getReferenceData()
      .then(references => references.loadRawMaterialIds()).catch(() => null);
    async function readClaimStakeRates({ faction, profile }, consumption) {
      const snapshot = await accountCache.get(accountCacheKey('claim-stake-rates', faction, profile), async () => {
        // Read the current Game catalogs together with the stakes and planets.
        const { createMiningReferenceData } = await import('./c4-mining-geography.mjs');
        const references = createMiningReferenceData();
        try {
          return await references.loadClaimStakes(profile, { includeGrossRates: true });
        } finally {
          references.dispose();
        }
      }, true);
      return snapshot.ok ? claimStakeRateReport(snapshot, consumption) : snapshot;
    }
    const aggregateMiningCache = new Map();
    async function readAggregateMining(owner, options, kind) {
      await getPtrSync();
      const identity = JSON.stringify(owner);
      const checkedAt = ptrStore.checkedAt(owner.profile);
      const cached = aggregateMiningCache.get(kind);
      if (options.backfill && !options.force && cached?.identity === identity && cached.checkedAt === checkedAt) {
        return cached.report;
      }
      const report = await readMining(owner, options, kind, true);
      if (report.ok && !report.historyUnavailable && !report.syncWarning) {
        aggregateMiningCache.set(kind, { identity, checkedAt: ptrStore.checkedAt(owner.profile), report });
      }
      return report;
    }

    handle('consumption:total', async (options = {}) => {
      const owner = profileFor(await settings.get(), options.faction);
      if (!owner.profile) return { error: 'Configure a C4 player profile in Settings.' };
      if (options.claimStakeRates === true) return readClaimStakeRates(owner, true);
      const miningRequest = readAggregateMining(owner, options, 'consumption').catch(error => ({ error: error.message }));
      const [mining, scanning, crafting, stakeConsumption, activityConsumption, rawMaterialIds] = await Promise.all([
        miningRequest,
        readScanning(owner, { ...options, fleetFilter: '', period: 'launch' }, false),
        readCrafting(owner, options, 'consumption').catch(error => ({ error: error.message })),
        readStakeResources(owner.profile, options.force === true, 'consumption').catch(error => ({ warning: error.message })),
        readActivityResources(owner, miningRequest).catch(error => ({ warning: error.message })),
        readRawMaterialIds(),
      ]);
      return {
        ...consumptionReport({ mining, scanning, crafting, stakeConsumption, activityConsumption }),
        craftingJobs: crafting.craftingJobs,
        rawMaterialIds,
        coverage: {
          scanning: { error: scanning.error, importing: scanning.needsBackfill, retry: scanning.retryBackfill },
          mining: { error: mining.error ?? mining.syncWarning, checkedAt: mining.historyCheckedAt },
          crafting: {
            error: crafting.error ?? crafting.warning ?? crafting.baselineWarning,
            importing: (crafting.needsBackfill && !crafting.warning) || (crafting.baselinePending && !crafting.baselineWarning),
            unresolvedSources: crafting.unresolvedSources,
          },
          stakes: { warning: stakeConsumption.warning, pending: stakeConsumption.pending, status: stakeConsumption.status },
          activities: {
            warning: activityConsumption.warning, pending: activityConsumption.pending,
            status: activityConsumption.status, fleetHistory: activityConsumption.fleetHistory,
          },
        },
      };
    });
    async function readActivityResources({ faction, profile }, sync) {
      const [ptr, references, roster] = await Promise.all([
        getPtrSync(), getReferenceData(), readFleet(faction, profile).catch(() => null), sync,
      ]);
      const output = await ptr.readActivityConsumption(profile, roster?.fleets);
      const { resources, geography } = await references.load(output.rows);
      const systemsByBody = new Map(geography.planets.map(body => [body.id, body.system]));
      const rows = output.rows.map(row => ({ ...row, system: row.system ?? systemsByBody.get(row.planet) }));
      return { ...output, rows, resources: { 0: 'Ammunition', 2: 'Fuel', 3: 'Repair Kit', ...resources }, geography };
    }
    async function readStakeResources(profile, force, kind, source) {
      const [ptr, references] = await Promise.all([getPtrSync(), getReferenceData()]);
      const output = await ptr.readClaimStakeResources(profile, references.loadClaimStakeBuildingCatalog, { force, kind });
      const rows = source ? output.rows.filter(row => row.source === source) : output.rows;
      const { resources, geography } = await references.load(rows);
      return { ...output, rows, resources, geography };
    }

    handle('production:daily', async (options = {}) => {
      const owner = profileFor(await settings.get(), options.faction);
      if (!owner.profile) return { error: 'Configure a C4 player profile in Settings.' };
      if (options.claimStakeRates === true) return readClaimStakeRates(owner, false);
      const [scanning, mining, crafting, stakeProduction, rawMaterialIds] = (await Promise.allSettled([
        readScanning(owner, { ...options, fleetFilter: '', period: 'launch' }, true, true),
        readAggregateMining(owner, options, 'production'),
        readCrafting(owner, options, 'production'),
        readStakeResources(owner.profile, options.force === true, 'production'),
        readRawMaterialIds(),
      ])).map(result => result.status === 'fulfilled' ? result.value : { error: String(result.reason?.message ?? result.reason) });
      const regionLabels = scanning.dailyLoot?.some(row => row.regionId != null)
        ? await getReferenceData().then(references => references.loadRegionLabels()).catch(() => undefined)
        : undefined;
      return {
        ...productionReport({ scanning, mining, crafting, stakeProduction, regionLabels }),
        rawMaterialIds,
        coverage: {
          scanning: {
            error: scanning.error, importing: scanning.needsBackfill, retry: scanning.retryBackfill, recoveries: scanning.recoveries,
            verified: scanning.verifiedReceipts, missingLootDates: scanning.missingLootDates,
          },
          mining: {
            error: mining.error ?? mining.syncWarning, checkedAt: mining.historyCheckedAt,
            missingDates: mining.issues?.map(issue => issue.time.slice(0, 10)),
          },
          crafting: {
            error: crafting.error ?? crafting.warning ?? crafting.baselineWarning,
            importing: (crafting.needsBackfill && !crafting.warning) || (crafting.baselinePending && !crafting.baselineWarning),
            missingDates: crafting.baselineUnavailable?.map(row => row.time.slice(0, 10)),
          },
          stakes: {
            warning: stakeProduction.error ?? stakeProduction.warning,
            pending: stakeProduction.pending, status: stakeProduction.status,
          },
        },
      };
    });
    const empty = () => ({ ok: true, rows: [], fleets: [], resources: [], days: [], events: [], trades: [], rawTransactions: [], checkedAt: new Date().toISOString() });
    for (const name of ['earnings:snapshot', 'earnings:cargo-allocation', 'marketplace:snapshot', 'marketplace:sync', 'sdu:consumption', 'consumption:crafting', 'consumption:upgrading', 'consumption:cargo', 'optimization:scanning', 'optimization:upgrading', 'telemetry:rpc-usage-day']) handle(name, empty);
    handle('rpc-limiter:send-settings', () => ({ ok: false, error: 'Not connected in the empty C4 shell' }));
    win = new BrowserWindow({
      width: 1440, height: 920, minWidth: 1100, minHeight: 720,
      title: 'My Star Atlas C4', backgroundColor: '#101316',
      icon: path.join(__dirname, 'assets/my-star-atlas-c4.ico'),
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    Menu.setApplicationMenu(null);
    return win.loadURL(page);
  }).catch(error => { dialog.showErrorBox('MSA C4 startup failed', error.message); app.quit(); });
  app.on('window-all-closed', () => app.quit());
}
