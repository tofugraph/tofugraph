// Recovery copies: a state that a runner keeps encrypted, where a workflow keeps it as an artifact, when the server
// took no copy of it. Only the server holds the key, and gives it to those who may read the transaction's state.

const enc = new TextEncoder();
/** The first bytes of a recovery copy. */
const MAGIC = enc.encode("TGRECOVER1");

/**
 * Encrypts a state with a transaction's recovery key (32 bytes), bound to the transaction: the magic, a 12-byte nonce,
 * then AES-256-GCM ciphertext with the transaction id as additional data.
 */
export async function sealRecovery(key: Uint8Array, txId: string, data: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", new Uint8Array(key), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(txId) }, k, new Uint8Array(data)));
  const out = new Uint8Array(MAGIC.length + iv.length + ct.length);
  out.set(MAGIC, 0);
  out.set(iv, MAGIC.length);
  out.set(ct, MAGIC.length + iv.length);
  return out;
}

/** Decrypts a recovery copy of transaction txId; throws when it is not one, or not this transaction's. */
export async function openRecovery(key: Uint8Array, txId: string, file: Uint8Array): Promise<Uint8Array> {
  if (file.length < MAGIC.length + 12 + 16 || !MAGIC.every((b, i) => file[i] === b)) throw new Error("this is not a Tofugraph recovery copy");
  const k = await crypto.subtle.importKey("raw", new Uint8Array(key), "AES-GCM", false, ["decrypt"]);
  const iv = new Uint8Array(file.subarray(MAGIC.length, MAGIC.length + 12));
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: enc.encode(txId) }, k, new Uint8Array(file.subarray(MAGIC.length + 12))));
  } catch {
    throw new Error(`this recovery copy is not one of transaction ${txId}, or it was changed`);
  }
}
