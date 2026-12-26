import fs from 'node:fs/promises';
import path from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import {
  IndentationText,
  Project,
  SyntaxKind,
  type CodeBlockWriter,
  type ObjectLiteralExpression,
  type PropertyAssignment,
  type SourceFile,
  type VariableDeclaration,
} from 'ts-morph';
import { copyTemplateFile } from '../../utils/template.js';
import { getErrorMessage, hasErrorCode } from '../../utils/error.js';
import { validateKebabCaseName } from '../../utils/names.js';
import { onPromptCancel, unlessCancelled, type ExitCode } from '../../utils/exit.js';

function getObjectLiteral(
  node: VariableDeclaration | PropertyAssignment,
): ObjectLiteralExpression | null {
  const initializer = node.getInitializer();
  if (!initializer) return null;

  // Unwrap `{ ... } as const` before looking for the object literal.
  const asExpression = initializer.asKind(SyntaxKind.AsExpression);
  if (asExpression) {
    return asExpression.getExpression().asKind(SyntaxKind.ObjectLiteralExpression) ?? null;
  }
  return initializer.asKind(SyntaxKind.ObjectLiteralExpression) ?? null;
}

/** Variable names, then property names, under which a registry file keeps its operations record. */
const REGISTRY_VARIABLE_NAME_LIST = ['operationsRecord', 'operationRecord', 'ContractRecord', 'contractRecord'];
const REGISTRY_PROPERTY_NAME_LIST = ['contractRecord', 'operationsRecord', 'operationRecord'];

/** The operations record of a registry file: a top-level variable first, a property of another object second. */
function findRegistryObjectLiteral(sourceFile: SourceFile): ObjectLiteralExpression | null {
  for (const dec of sourceFile.getVariableDeclarations()) {
    if (REGISTRY_VARIABLE_NAME_LIST.includes(dec.getName())) {
      const objLit = getObjectLiteral(dec);
      if (objLit) {
        return objLit;
      }
    }
  }
  for (const prop of sourceFile.getDescendantsOfKind(SyntaxKind.PropertyAssignment)) {
    if (REGISTRY_PROPERTY_NAME_LIST.includes(prop.getName())) {
      const objLit = getObjectLiteral(prop);
      if (objLit) {
        return objLit;
      }
    }
  }
  return null;
}

/** True when the record already has an entry under `definitionKeyPath`, quoted either way or bare. */
function recordHasKey(record: ObjectLiteralExpression, definitionKeyPath: string): boolean {
  return record.getProperties().some((prop) => {
    const assignment = prop.asKind(SyntaxKind.PropertyAssignment);
    if (!assignment) return false;
    const nameText = assignment.getName();
    return nameText === `"${definitionKeyPath}"` || nameText === `'${definitionKeyPath}'` || nameText === definitionKeyPath;
  });
}

type RegistrationStatus = 'success' | 'exists' | 'not_found';

export function addOperationSignatureToRegistryFile(
  registryPath: string,
  newOperationName: string,
  definitionKeyPath: string,
): RegistrationStatus {
  const project = new Project({
    manipulationSettings: {
      indentationText: IndentationText.TwoSpaces,
    },
  });
  const sourceFile = project.addSourceFileAtPath(registryPath);

  const record = findRegistryObjectLiteral(sourceFile);
  if (!record) {
    return 'not_found';
  }
  if (recordHasKey(record, definitionKeyPath)) {
    return 'exists';
  }

  record.addPropertyAssignment({
    name: `"${definitionKeyPath}"`,
    initializer: (writer: CodeBlockWriter) => {
      writer
        .write('{')
        .writeLine('type: "operation",')
        .writeLine(`description: "New operation: ${newOperationName}",`)
        .writeLine(
          'inputSchema: Type.Object({ x: Type.Number(), y: Type.Number(), z: Type.Number() }),',
        )
        .writeLine('outputSchema: Type.Object({ value: Type.Number() }),')
        .writeLine('errorSchema: Type.Object({ message: Type.String() }),')
        .writeLine('version: "1.0.0"')
        .write('}');
    },
  });
  sourceFile.saveSync();
  return 'success';
}

/** The first of the conventional registry locations under `cwd` that is a file. */
async function findRegistryFile(cwd: string): Promise<string | undefined> {
  const candidateList = [
    path.join(cwd, 'src', 'contract-registry.ts'),
    path.join(cwd, 'src', 'contracts-registry.ts'),
    path.join(cwd, 'contract-registry.ts'),
    path.join(cwd, 'contracts-registry.ts'),
  ];
  for (const candidate of candidateList) {
    try {
      if ((await fs.stat(candidate)).isFile()) {
        return candidate;
      }
    } catch {
      // Candidate path is missing or unreadable — try the next one.
    }
  }
  return undefined;
}

/** The import specifier for the registry, as the definition file in `destDir` must write it. */
function registryImportPathFrom(destDir: string, registryPath: string): string {
  const registryRelative = path
    .relative(destDir, registryPath)
    .split(path.sep)
    .join('/')
    .replace(/\.ts$/, '.js');
  return registryRelative.startsWith('.') ? registryRelative : `./${registryRelative}`;
}

async function promptOperationName(initialName: string | undefined): Promise<string | undefined> {
  const answers = await unlessCancelled(p.group(
    {
      operationName: async () =>
        initialName !== undefined
          ? initialName
          : p.text({
              message: 'What is the name of your new operation?',
              placeholder: 'my-operation',
              validate: (val) => validateKebabCaseName('Operation', val),
            }),
    },
    {
      onCancel: onPromptCancel,
    },
  ));
  return answers?.operationName.trim();
}

function registerOperationWithSpinner(
  spinner: ReturnType<typeof p.spinner>,
  registryPath: string,
  operationName: string,
  definitionKeyPath: string,
): ExitCode {
  spinner.start(`Registering operation in ${pc.green(registryPath)}...`);
  const status = addOperationSignatureToRegistryFile(registryPath, operationName, definitionKeyPath);

  if (status === 'success') {
    spinner.stop('Registered successfully.');
    p.outro(pc.green(`✅ Operation ${operationName} created successfully!`));
    return 0;
  }
  if (status === 'exists') {
    spinner.stop('Already exists.');
    p.log.warn(`Signature for ${definitionKeyPath} was already present in registry.`);
    p.outro(pc.green(`✅ Operation file created successfully.`));
    return 0;
  }
  spinner.error('Failed to register.');
  p.log.error('Could not find operations record variable inside registry file to append signature.');
  p.outro(pc.yellow('⚠ Operation file created, but not registered.'));
  return 1;
}

interface OperationDestination {
  destDir: string;
  definitionFile: string;
  definitionKeyPath: string;
}

async function resolveOperationDestination(
  registryPath: string,
  operationName: string,
): Promise<OperationDestination> {
  const registryDir = path.dirname(registryPath);
  const hasOperationsSubdir = await fs.stat(path.join(registryDir, 'operations'))
    .then((s) => s.isDirectory())
    .catch(() => false);
  const destDir = hasOperationsSubdir ? path.join(registryDir, 'operations') : registryDir;
  const definitionFile = path.join(destDir, `${operationName}.definition.ts`);
  const definitionKeyPath = hasOperationsSubdir
    ? `./operations/${operationName}.definition.js`
    : `./${operationName}.definition.js`;
  return { destDir, definitionFile, definitionKeyPath };
}

export async function createOperation(
  options: { name?: string | undefined } = {},
): Promise<ExitCode> {
  p.intro(pc.cyan('Create a new Operation'));

  if (options.name !== undefined) {
    const invalid = validateKebabCaseName('Operation', options.name);
    if (invalid) {
      p.log.error(pc.red(invalid));
      return 1;
    }
  }

  const registryPath = await findRegistryFile(process.cwd());
  if (registryPath === undefined) {
    p.log.error(pc.red('Could not find contract registry file in src/contract-registry.ts or src/contracts-registry.ts.'));
    p.log.info('Make sure you run this command inside a Rawbox plugin directory (e.g. plugins/<plugin-name>/).');
    return 1;
  }

  p.log.info(`Found registry file at: ${pc.green(registryPath)}`);

  const operationName = await promptOperationName(options.name);
  if (operationName === undefined) {
    return 0;
  }

  const camelCaseName = operationName.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
  const { destDir, definitionFile, definitionKeyPath } = await resolveOperationDestination(
    registryPath,
    operationName,
  );

  const s = p.spinner();
  s.start(`Generating operation definition file in ${pc.green(definitionFile)}...`);

  try {
    const registryImportPath = registryImportPathFrom(destDir, registryPath);

    try {
      await copyTemplateFile(
        'operation/operation.definition.ts.ejs',
        definitionFile,
        { camelCaseName, operationName, definitionKeyPath, registryImportPath },
        { exclusive: true },
      );
    } catch (error) {
      if (!hasErrorCode(error, 'EEXIST')) {
        throw error;
      }
      s.error('Already exists.');
      p.log.error(pc.red(`${definitionFile} already exists; remove it first to regenerate it.`));
      return 1;
    }

    s.stop('Operation definition generated.');
    return registerOperationWithSpinner(s, registryPath, operationName, definitionKeyPath);
  } catch (error) {
    s.error('Failed.');
    p.log.error(pc.red(`Error: ${getErrorMessage(error)}`));
    return 1;
  }
}
