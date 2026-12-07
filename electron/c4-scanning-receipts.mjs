import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';
import { getBase58Decoder } from '@solana/kit';

const RECOVERED = 4; // ScanSignal status used by the Atlas Kit lifecycle decoder.
const NO_CONTACT = 3;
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

function decodeObservation(account, profile) {
  if (account?.owner !== ZINK_PTR_PROGRAM_ADDRESSES.sage || account.executable || account.data?.[1] !== 'base64') return null;
  const bytes = Buffer.from(account.data[0], 'base64');
  if (bytes.length !== decoder.fixedSize || !bytes.subarray(0, discriminator.length).equals(discriminator)) return null;
  const value = decoder.decode(bytes);
  if ((value.status !== RECOVERED && value.status !== NO_CONTACT) ||
      value.gameId !== ZINK_PTR_GAME_ADDRESS || value.ownerProfile !== profile) return null;
  return {
    fleet: value.fleet, sequence: String(value.sequence), attemptSlot: String(value.commitSlot),
    status: value.status === RECOVERED ? 'recovered' : 'no-contact', patternId: value.scanPatternId,
    xpRequestedNano: String(value.rewardXp), xpAwarded: String(value.xpAwarded),
    ...(value.regionId > 0 ? { regionId: value.regionId } : {}),
    ...(value.status === RECOVERED ? {
      cargoId: value.cargoId, quantity: String(value.acceptedQuantity), rarity: sage.ScanRarity[value.rarity] ?? null,
    } : {}),
  };
}

export function scanReceiptWitness(signal, { sequence, attemptSlot }) {
  return JSON.stringify([signal, String(sequence), String(attemptSlot)]);
}

export function decodeScanReceipt(account, profile, recovery) {
  const observation = decodeObservation(account, profile);
  if (observation?.status !== 'recovered' || observation.fleet !== recovery.fleetAddress ||
      scanReceiptWitness(recovery.receipt.signal, observation) !== scanReceiptWitness(recovery.receipt.signal, recovery.receipt)) return null;
  return { cargoId: observation.cargoId, quantity: observation.quantity };
}

export function attachScanXp(awards, observations) {
  return awards.map(award => {
    const observation = award.receipt && observations.get(scanReceiptWitness(award.receipt.signal, award.receipt));
    const verified = observation && observation.status === award.status && observation.fleet === award.fleetAddress &&
      observation.slot >= award.slot && /^\d+$/.test(observation.xpRequestedNano ?? '') && /^\d+$/.test(observation.xpAwarded ?? '');
    return {
      ...award, xpRequestedNano: verified ? observation.xpRequestedNano : null, xpAwarded: verified ? observation.xpAwarded : null,
      ...(verified && observation.patternId != null ? { patternId: observation.patternId } : {}),
      ...(verified && observation.regionId != null ? { regionId: observation.regionId } : {}),
    };
  });
}

function lootOf(observation) {
  const { cargoId, quantity, rarity, patternId, regionId } = observation;
  return {
    cargoId, quantity, ...(rarity != null ? { rarity } : {}), ...(patternId != null ? { patternId } : {}),
    ...(regionId == null ? {} : { regionId }),
  };
}

export function createScanReceiptReader(store, rpc) {
  const checkedByProfile = new Map();
  const pending = new Map();

  async function read(profile, scans, awards) {
    const saved = store.scanReceipts(profile);
    const observations = store.scanReceiptObservations(profile);
    const matched = new Map();
    const latest = new Map();
    for (const recovery of scans) {
      if (recovery.kind !== 'recovery' || !recovery.receipt) continue;
      const { signal } = recovery.receipt;
      latest.set(signal, { ...recovery, status: 'recovered' });
      const observation = observations.get(scanReceiptWitness(signal, recovery.receipt));
      if (!observation || observation.quantity == null || observation.fleet !== recovery.fleetAddress || observation.slot < recovery.slot) continue;
      matched.set(recovery.id, lootOf(observation));
    }
    for (const award of awards) {
      if (award.receipt && award.slot >= (latest.get(award.receipt.signal)?.slot ?? 0)) latest.set(award.receipt.signal, award);
    }
    const newlyMatched = new Map([...matched].filter(([id, receipt]) =>
      !saved.has(id) || ['regionId', 'patternId', 'rarity'].some(key => saved.get(id)[key] == null && receipt[key] != null)));
    if (newlyMatched.size) store.saveScanReceipts(profile, newlyMatched);
    for (const [id, receipt] of matched) saved.set(id, receipt);
    if (!checkedByProfile.has(profile)) checkedByProfile.set(profile, new Map());
    const checked = checkedByProfile.get(profile);
    const candidates = [...latest.values()].filter(award => {
      const witness = scanReceiptWitness(award.receipt.signal, award.receipt);
      return !award.receiptCleared && observations.get(witness)?.xpAwarded == null && checked.get(award.receipt.signal) !== witness;
    });
    for (let offset = 0; offset < candidates.length; offset += 100) {
      const batch = candidates.slice(offset, offset + 100);
      try {
        const reply = await rpc.call('getMultipleAccounts', [
          batch.map(recovery => recovery.receipt.signal),
          { commitment: 'finalized', encoding: 'base64', minContextSlot: Math.max(...batch.map(recovery => recovery.slot)) },
        ]);
        if (reply?.value?.length !== batch.length || !Number.isSafeInteger(reply.context?.slot)) break;
        const recovered = new Map();
        for (const [index, award] of batch.entries()) {
          const observation = decodeObservation(reply.value[index], profile);
          const witness = scanReceiptWitness(award.receipt.signal, award.receipt);
          if (observation?.status === award.status && observation.fleet === award.fleetAddress && reply.context.slot >= award.slot &&
              scanReceiptWitness(award.receipt.signal, observation) === witness) {
            store.saveScanReceiptObservation(profile, witness, { ...observation, slot: reply.context.slot });
            if (award.status === 'recovered') recovered.set(award.id, lootOf(observation));
          }
          checked.set(award.receipt.signal, witness);
        }
        if (recovered.size) store.saveScanReceipts(profile, recovered);
        for (const [id, receipt] of recovered) saved.set(id, receipt);
      } catch {
        break; // The archived scan counts remain usable if z.ink cannot serve the receipts.
      }
    }
    return saved;
  }

  return (profile, scans, awards = []) => {
    if (!pending.has(profile)) pending.set(profile, read(profile, scans, awards).finally(() => pending.delete(profile)));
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
    const subscriptions = new Set();
    handshake = setTimeout(() => { if (socket === active) reconnect(); }, 15_000);
    handshake.unref();
    active.addEventListener('open', () => {
      if (socket !== active) return;
      for (const [index, state] of [RECOVERED, NO_CONTACT].entries()) {
        const filters = [...scanSignalFilters(owner), { memcmp: { offset: 10, bytes: base58.decode(Uint8Array.of(state)) } }];
        active.send(JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'programSubscribe', params: [
          ZINK_PTR_PROGRAM_ADDRESSES.sage, { commitment: 'finalized', encoding: 'base64', filters },
        ] }));
      }
    });
    active.addEventListener('message', event => {
      if (socket !== active) return;
      try {
        const message = JSON.parse(event.data);
        if (message.id === 1 || message.id === 2) {
          if (!Number.isSafeInteger(message.result)) { reconnect(); return; }
          subscriptions.add(message.result);
          if (subscriptions.size === 2) {
            clearTimeout(handshake);
            status = 'watching';
          }
          return;
        }
        if (message.method !== 'programNotification' || !subscriptions.has(message.params?.subscription)) return;
        const { context, value } = message.params.result;
        if (!Number.isSafeInteger(context?.slot) || typeof value?.pubkey !== 'string') return;
        const receipt = decodeObservation(value.account, owner);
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
