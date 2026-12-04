import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { getBase58Decoder } from '@solana/kit';

const RECOVERED = 4; // ScanSignal status used by the Atlas Kit lifecycle decoder.
const decoder = sage.getScanSignalDecoder();
const discriminator = Buffer.from(sage.getScanSignalDiscriminatorBytes());
const base58 = getBase58Decoder();

export function scanSignalFilters(profile) {
  return [
    { memcmp: { offset: 0, bytes: base58.decode(discriminator) } },
    { memcmp: { offset: 12, bytes: ZINK_PTR_GAME_ADDRESS } },
    { memcmp: { offset: 44, bytes: profile } },
  ];
}

export function decodeRecoveredReceipt(account, profile) {
  if (account?.owner !== ZINK_PTR_PROGRAM_ADDRESSES.sage || account.executable || account.data?.[1] !== 'base64') return null;
  const bytes = Buffer.from(account.data[0], 'base64');
  if (bytes.length !== decoder.fixedSize || !bytes.subarray(0, discriminator.length).equals(discriminator)) return null;
  const value = decoder.decode(bytes);
  if (value.status !== RECOVERED || value.gameId !== ZINK_PTR_GAME_ADDRESS || value.ownerProfile !== profile) return null;
  return {
    fleet: value.fleet, sequence: String(value.sequence), attemptSlot: String(value.commitSlot),
    cargoId: value.cargoId, quantity: String(value.acceptedQuantity),
  };
}

export function scanReceiptWitness(signal, { sequence, attemptSlot }) {
  return JSON.stringify([signal, String(sequence), String(attemptSlot)]);
}

export function decodeScanReceipt(account, profile, recovery) {
  const receipt = decodeRecoveredReceipt(account, profile);
  if (!receipt || receipt.fleet !== recovery.fleetAddress ||
      scanReceiptWitness(recovery.receipt.signal, receipt) !== scanReceiptWitness(recovery.receipt.signal, recovery.receipt)) return null;
  return { cargoId: receipt.cargoId, quantity: receipt.quantity };
}

export function createScanReceiptReader(store, rpc) {
  const checkedByProfile = new Map();
  const pending = new Map();

  async function read(profile, scans) {
    const saved = store.scanReceipts(profile);
    const observations = store.scanReceiptObservations(profile);
    const matched = new Map();
    const latest = new Map();
    for (const recovery of scans) {
      if (recovery.kind !== 'recovery' || !recovery.receipt) continue;
      const { signal } = recovery.receipt;
      latest.set(signal, recovery);
      if (saved.has(recovery.id)) continue;
      const observation = observations.get(scanReceiptWitness(signal, recovery.receipt));
      if (!observation || observation.fleet !== recovery.fleetAddress || observation.slot < recovery.slot) continue;
      matched.set(recovery.id, { cargoId: observation.cargoId, quantity: observation.quantity });
    }
    if (matched.size) store.saveScanReceipts(profile, matched);
    for (const [id, receipt] of matched) saved.set(id, receipt);
    if (!checkedByProfile.has(profile)) checkedByProfile.set(profile, new Map());
    const checked = checkedByProfile.get(profile);
    const candidates = [...latest.values()].filter(recovery =>
      !recovery.receiptCleared && !saved.has(recovery.id) && checked.get(recovery.receipt.signal) !== recovery.id);
    for (let offset = 0; offset < candidates.length; offset += 100) {
      const batch = candidates.slice(offset, offset + 100);
      try {
        const reply = await rpc.call('getMultipleAccounts', [
          batch.map(recovery => recovery.receipt.signal),
          { commitment: 'finalized', encoding: 'base64', minContextSlot: Math.max(...batch.map(recovery => recovery.slot)) },
        ]);
        if (reply?.value?.length !== batch.length) break;
        const recovered = new Map();
        for (const [index, recovery] of batch.entries()) {
          const receipt = decodeScanReceipt(reply.value[index], profile, recovery);
          if (receipt) recovered.set(recovery.id, receipt);
        }
        if (recovered.size) store.saveScanReceipts(profile, recovered);
        for (const recovery of batch) checked.set(recovery.receipt.signal, recovery.id);
        for (const [id, receipt] of recovered) saved.set(id, receipt);
      } catch {
        break; // The archived scan counts remain usable if z.ink cannot serve the receipts.
      }
    }
    return saved;
  }

  return (profile, scans) => {
    if (!pending.has(profile)) pending.set(profile, read(profile, scans).finally(() => pending.delete(profile)));
    return pending.get(profile);
  };
}

export function createScanReceiptWatcher(store, url, { connect = endpoint => new WebSocket(endpoint) } = {}) {
  let profile, socket, retry, handshake;
  let status = 'inactive';
  let revision = 0;

  function disconnect() {
    clearTimeout(retry);
    clearTimeout(handshake);
    const previous = socket;
    socket = null;
    previous?.close();
  }

  function reconnect() {
    disconnect();
    status = 'reconnecting';
    retry = setTimeout(open, 15_000);
    retry.unref();
  }

  function open() {
    status = 'connecting';
    const owner = profile;
    let active;
    try { active = socket = connect(url); }
    catch { reconnect(); return; }
    let subscription;
    handshake = setTimeout(() => { if (socket === active) reconnect(); }, 15_000);
    handshake.unref();
    active.addEventListener('open', () => {
      if (socket !== active) return;
      const filters = [...scanSignalFilters(owner), { memcmp: { offset: 10, bytes: base58.decode(Uint8Array.of(RECOVERED)) } }];
      active.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'programSubscribe', params: [
        ZINK_PTR_PROGRAM_ADDRESSES.sage, { commitment: 'finalized', encoding: 'base64', filters },
      ] }));
    });
    active.addEventListener('message', event => {
      if (socket !== active) return;
      try {
        const message = JSON.parse(event.data);
        if (message.id === 1) {
          if (!Number.isSafeInteger(message.result)) { reconnect(); return; }
          subscription = message.result;
          clearTimeout(handshake);
          status = 'watching';
          return;
        }
        if (subscription == null || message.method !== 'programNotification' || message.params?.subscription !== subscription) return;
        const { context, value } = message.params.result;
        if (!Number.isSafeInteger(context?.slot) || typeof value?.pubkey !== 'string') return;
        const receipt = decodeRecoveredReceipt(value.account, owner);
        if (!receipt) return;
        if (store.saveScanReceiptObservation(owner, scanReceiptWitness(value.pubkey, receipt), { ...receipt, slot: context.slot })) {
          revision += 1;
        }
      } catch (error) {
        console.warn('Unable to capture scan receipt:', error.message);
      }
    });
    const onDisconnect = () => { if (socket === active) reconnect(); };
    active.addEventListener('error', onDisconnect);
    active.addEventListener('close', onDisconnect);
  }

  return {
    watch(owner) {
      if (owner === profile) return;
      disconnect();
      profile = owner;
      if (owner) open();
      else status = 'inactive';
    },
    status: () => status,
    revision: owner => owner === profile ? revision : 0,
    dispose() { this.watch(null); },
  };
}
