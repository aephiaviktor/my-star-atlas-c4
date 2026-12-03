import { sage } from '@aephia/atlas-kit/bindings';
import { ZINK_PTR_GAME_ADDRESS, ZINK_PTR_PROGRAM_ADDRESSES } from '@aephia/atlas-kit/client';

const RECOVERED = 4; // ScanSignal status used by the Atlas Kit lifecycle decoder.
const decoder = sage.getScanSignalDecoder();
const discriminator = Buffer.from(sage.getScanSignalDiscriminatorBytes());

export function decodeScanReceipt(account, profile, recovery) {
  if (account?.owner !== ZINK_PTR_PROGRAM_ADDRESSES.sage || account.executable || account.data?.[1] !== 'base64') return null;
  const bytes = Buffer.from(account.data[0], 'base64');
  if (bytes.length !== decoder.fixedSize || !bytes.subarray(0, discriminator.length).equals(discriminator)) return null;
  const value = decoder.decode(bytes);
  if (value.status !== RECOVERED || value.gameId !== ZINK_PTR_GAME_ADDRESS || value.ownerProfile !== profile ||
      value.fleet !== recovery.fleetAddress || value.sequence.toString() !== recovery.receipt.sequence ||
      value.commitSlot !== BigInt(recovery.receipt.attemptSlot)) return null;
  return { cargoId: value.cargoId, quantity: value.acceptedQuantity.toString() };
}

export function createScanReceiptReader(store, rpc) {
  const checkedByProfile = new Map();
  const pending = new Map();

  async function read(profile, scans) {
    const saved = store.scanReceipts(profile);
    const latest = new Map();
    const start = Date.now() - 30 * 86_400_000;
    for (const recovery of scans) {
      if (recovery.kind === 'recovery' && recovery.receipt && Date.parse(recovery.time) >= start) {
        latest.set(recovery.receipt.signal, recovery);
      }
    }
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
