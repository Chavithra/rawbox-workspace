import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { err, ok, Result } from 'neverthrow';

import type {
  Definition,
  DefinitionFileLocation,
  DefinitionLoader,
} from './definition-types.js';
import {
  type Contract,
  type DefinitionPath,
} from '../contracts/contract-registry-types.js';
import { definitionGuard } from './definition-utils.js';

export function createLoadDefinition<
  TContract extends Contract,
  TDefinition extends Definition<TContract>,
>(
  // Used purely as a boolean gate below; the loaded module is narrowed by the
  // explicit `as TDefinition` cast, never by this predicate. Typing it as a
  // `contract is TContract` predicate coupled the guard's asserted type to
  // TContract without buying any narrowing, which broke as soon as the two
  // stopped being spelled identically.
  contractGuard: (contract: object) => boolean,
): DefinitionLoader<TContract, TDefinition> {
  async function loadDefinitionFromAbsolutePath(
    definitionAbsolutePath: DefinitionPath,
  ): Promise<Result<TDefinition, string>> {
    if (!path.isAbsolute(definitionAbsolutePath)) {
      return err(
        `Parameter 'definitionAbsolutePath' should be absolute: '${definitionAbsolutePath}'`,
      );
    }

    try {
      const module = await import(pathToFileURL(definitionAbsolutePath).href);
      const definition = module.default;

      if (!definitionGuard(definition)) {
        return err(
          `Module default export from '${definitionAbsolutePath}' is not a valid Definition.`,
        );
      }

      if (!contractGuard(definition.contract)) {
        return err(
          `Contract in '${definitionAbsolutePath}' is not a valid contract for this loader.`,
        );
      }

      return ok(definition as TDefinition);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return err(
        `Failed to load definition from '${definitionAbsolutePath}': ${message}`,
      );
    }
  }

  return async (
    definitionFileLocation: DefinitionFileLocation,
  ): Promise<Result<TDefinition, string>> => {
    const { contractRegistryPath, definitionPath } = definitionFileLocation;

    const definitionAbsolutePath = path.isAbsolute(definitionPath)
      ? definitionPath
      : path.join(path.dirname(contractRegistryPath), definitionPath);

    return loadDefinitionFromAbsolutePath(definitionAbsolutePath);
  };
}
