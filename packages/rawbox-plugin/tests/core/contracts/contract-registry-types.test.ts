import { describe, expect, it } from 'vitest';

import {
  CONTRACT_TYPE,
  type Contract,
} from '../../../src/core/contracts/contract-registry-types.js';

describe('Contract.type', () => {
  it('admits only the declared contract kinds', () => {
    // @ts-expect-error a misspelled kind is not a contract type
    const misspelled: Contract = { type: 'operaton' };

    expect(Object.values(CONTRACT_TYPE)).not.toContain(misspelled.type);
  });
});
