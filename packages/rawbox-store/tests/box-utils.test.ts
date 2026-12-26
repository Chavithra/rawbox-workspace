import { describe, it, expect } from 'vitest';

import { buildBoxRecord, buildRecord } from '../src/box-utils.js';
import type { Box, WriteBoxLocation, BoxStrategy } from '../src/box.js';

describe('box-utils', () => {
  const strategy: BoxStrategy = { name: 'lmdb-kv', valueSizeMax: 1024 };
  const simpleLocations: Record<string, WriteBoxLocation> = {
    input: { key: 'key1', strategy },
    output: { key: 'key2', strategy },
  };

  describe('buildBoxRecord', () => {
    it('should turn a BoxLocationRecord into a BoxRecord when all keys match', () => {
      const values = {
        input: 'value-for-1',
        output: 'value-for-2',
      };

      const result = buildBoxRecord(simpleLocations, values, 'flow1', 'space1');

      expect(result._unsafeUnwrap()).toEqual({
        input: {
          content: 'value-for-1',
          location: { key: 'key1', workflow: 'flow1', workspace: 'space1', strategy },
        },
        output: {
          content: 'value-for-2',
          location: { key: 'key2', workflow: 'flow1', workspace: 'space1', strategy },
        },
      });
    });

    it('keeps the workflow a read names, and fills in one that is absent or empty', () => {
      const result = buildBoxRecord(
        {
          foreign: { key: 'k', strategy, workflow: 'other' },
          own: { key: 'k', strategy },
          unnamed: { key: 'k', strategy, workflow: '' },
        },
        { foreign: 1, own: 2, unnamed: 3 },
        'flow1',
        'space1',
      );

      const boxes = result._unsafeUnwrap();
      expect(boxes['foreign']?.location.workflow).toBe('other');
      expect(boxes['own']?.location.workflow).toBe('flow1');
      expect(boxes['unnamed']?.location.workflow).toBe('flow1');
    });

    it('accepts a value that is undefined, and refuses one that is only inherited', () => {
      const locations = { constructor: { key: 'k', strategy } };

      expect(
        buildBoxRecord(locations, { constructor: undefined }, 'flow1', 'space1').isOk(),
      ).toBe(true);
      expect(buildBoxRecord(locations, {}, 'flow1', 'space1')._unsafeUnwrapErr()).toBe(
        'Field constructor not found in the values record',
      );
    });

    it('should return an error Result when a key is not found in the values record', () => {
      const result = buildBoxRecord(
        simpleLocations,
        { input: 'value-for-1' },
        'flow1',
        'space1',
      );

      expect(result._unsafeUnwrapErr()).toBe('Field output not found in the values record');
    });
  });

  describe('buildRecord', () => {
    const boxOf = (key: string, content: unknown): Box<unknown> => ({
      content,
      location: { workspace: 'space1', workflow: 'flow1', key, strategy },
    });

    it('names each content by the field whose location has its key', () => {
      const record = buildRecord(simpleLocations, [
        boxOf('key2', 'second'),
        boxOf('unrelated', 'ignored'),
        boxOf('key1', null),
      ]);

      expect(record).toEqual({ input: null, output: 'second' });
    });

    it('leaves out a field no box answers, and takes the first of two boxes with one key', () => {
      const record = buildRecord(simpleLocations, [boxOf('key1', 'first'), boxOf('key1', 'later')]);

      expect(record).toEqual({ input: 'first' });
      expect(Object.keys(record)).toEqual(['input']);
    });
  });
});
