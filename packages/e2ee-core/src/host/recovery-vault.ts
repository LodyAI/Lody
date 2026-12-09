import { Result, type Schema } from 'effect';
import { keyId } from '../internal/foundation/identifiers';
import { ownCiphertext, type VaultCiphertext } from '../internal/recovery/ciphertext';
import type { RecoveryVaultCiphertextDto } from './recovery-vault-schemas';

export {
  RecoveryVaultCiphertextDto,
  RecoveryVaultPutRequest,
  RecoveryVaultReadRequest,
  RecoveryVaultIndexReadRequest,
  RecoveryVaultIndexCasRequest,
  RecoveryVaultIndexCasReply,
  RecoveryVaultDeleteRequest,
} from './recovery-vault-schemas';

const isHexBytes = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length % 2 === 0 &&
  /^[0-9a-f]+$/.test(value);
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (x) => parseInt(x, 16));

/** Encode a vault ciphertext for the wire. @category Recovery vault wire contract */
export const encodeRecoveryVaultCiphertext = (
  value: VaultCiphertext
): RecoveryVaultCiphertextDto => ({
  entryId: value.entryId,
  revision: value.revision,
  ciphertext: keyId(value.body),
});

/** Decode and validate a vault ciphertext from the wire. @category Recovery vault wire contract */
export const decodeRecoveryVaultCiphertext = (
  value: unknown
): Result.Result<VaultCiphertext, Schema.SchemaError | Error> =>
  Result.try({
    try: () => {
      if (typeof value !== 'object' || value === null) throw new Error('invalid vault ciphertext');
      const dto = value as Record<string, unknown>;
      if (
        typeof dto.entryId !== 'string' ||
        typeof dto.revision !== 'number' ||
        !Number.isSafeInteger(dto.revision) ||
        !isHexBytes(dto.ciphertext)
      )
        throw new Error('invalid vault ciphertext');
      return ownCiphertext({
        entryId: dto.entryId,
        revision: dto.revision,
        body: fromHex(dto.ciphertext),
      });
    },
    catch: (error) => (error instanceof Error ? error : new Error('invalid vault ciphertext')),
  });
