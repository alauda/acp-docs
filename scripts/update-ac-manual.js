#!/usr/bin/env node

import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const projectRoot = dirname(__dirname);

const AC_REPO_URL = 'git@gitlab-ce.alauda.cn:alauda/ac.git';
const TEMP_DIR = join(projectRoot, 'local', 'temp-ac-clone');
const AC_MANUAL_SOURCE = join(TEMP_DIR, 'manual');
const AC_DOCS_TARGET = join(projectRoot, 'docs', 'en', 'ui', 'cli_tools', 'ac');

const ADMIN_REFERENCE = 'administrator-command-reference.md';
const REGISTRY_GUIDANCE = [
  '## Registry administration',
  '',
  'If your version of AC includes `ac adm registry`, run `ac adm registry --help` to list its',
  'internal Registry administrator commands.',
];
const REGISTRY_GC_GUIDANCE = [
  '- `ac adm registry gc` previews unreferenced Registry blobs by default. Before using `--confirm`,',
  '  follow [Run Registry garbage collection](../../../configure/registry/managing_access_and_cleanup.mdx#run-registry-garbage-collection)',
  '  to verify the target Pod, enable read-only mode, and stop concurrent writes.',
];
const REGISTRY_MIGRATE_GUIDANCE = [
  '- For AC versions that provide `ac adm registry migrate`, use',
  '  `ac adm registry migrate metadata` to scan a read-only mount of a legacy Distribution v2',
  '  filesystem and `ac adm registry migrate report` to view the saved JSON report. These are local',
  '  commands and do not require cluster credentials. Neither migrates images or writes to the Image API. See',
  '  [Inspect legacy Registry metadata](../../../configure/registry/managing_access_and_cleanup.mdx#inspect-legacy-registry-metadata).',
];

async function readCommandSource(sourcePath) {
  try {
    return await fs.readFile(sourcePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

function goTokens(source) {
  // Keep Go string and rune literals whole, and discard comments.
  return (source.match(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|`[^`]*`|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\w+|\S/g) ?? [])
    .filter(token => !token.startsWith('//') && !token.startsWith('/*'));
}

function findGroupEnd(tokens, start) {
  let depth = 1;
  for (let i = start + 1; i < tokens.length; i += 1) {
    if (['(', '[', '{'].includes(tokens[i])) depth += 1;
    if ([')', ']', '}'].includes(tokens[i])) depth -= 1;
    if (depth === 0) return i;
  }
  return -1;
}

function directSubcommands(tokens, factory) {
  // Recognize AC's Cobra convention: direct AddCommand calls on the returned
  // command in a named factory. Skip unfamiliar forms rather than guessing.
  const declaration = tokens.findIndex((token, i) => token === 'func' && tokens[i + 1] === factory);
  const params = declaration === -1 ? -1 : findGroupEnd(tokens, declaration + 2);
  if (params === -1 || tokens.slice(params + 1, params + 6).join(' ') !== '* cobra . Command {') {
    return new Set();
  }
  const start = params + 5;
  const end = findGroupEnd(tokens, start);
  const returnEnd = tokens[end - 1] === ';' ? end - 1 : end;
  if (end === -1 || tokens[returnEnd - 2] !== 'return') return new Set();
  const receiver = tokens[returnEnd - 1];
  const commands = new Set();
  for (let i = start + 1; i < returnEnd - 2; i += 1) {
    if (['{', '(', '['].includes(tokens[i])) {
      i = findGroupEnd(tokens, i);
      if (i === -1) break;
    } else if (tokens.slice(i, i + 4).join(' ') === `${receiver} . AddCommand (`) {
      const callEnd = findGroupEnd(tokens, i + 3);
      if (callEnd === -1) break;
      for (let arg = i + 4; arg < callEnd;) {
        // Match direct constructor calls, qualified or unqualified.
        const name = tokens[arg + 1] === '.' ? arg + 2 : arg;
        const argEnd = tokens[name + 1] === '(' ? findGroupEnd(tokens, name + 1) : -1;
        if (argEnd === -1 || (argEnd + 1 !== callEnd && tokens[argEnd + 1] !== ',')) break;
        commands.add(tokens[name]);
        arg = argEnd + 2;
      }
      i = callEnd;
    }
  }
  return commands;
}

async function readRegistryCapabilities(sourceRoot) {
  const adminDir = join(sourceRoot, 'pkg', 'cmd', 'adm');
  const registryDir = join(adminDir, 'registry');
  const registrations = async (file, factory) => directSubcommands(goTokens(await readCommandSource(file)), factory);
  const admin = await registrations(join(adminDir, 'adm.go'), 'NewCmdAdm');
  if (!admin.has('NewCmdAdmRegistry')) return { gc: false, migrate: false };

  const registry = await registrations(join(registryDir, 'registry.go'), 'NewCmdAdmRegistry');
  const gc = registry.has('NewCmdAdmRegistryGC');
  let migrate = false;
  if (registry.has('NewCmdAdmRegistryMigrate')) {
    const migration = await registrations(join(registryDir, 'migrate.go'), 'NewCmdAdmRegistryMigrate');
    if (migration.has('NewCmdAdmRegistryMigrateMetadata') && migration.has('NewCmdAdmRegistryMigrateReport')) {
      // The earlier checkpoint-based interface used the same command names.
      const report = goTokens(await readCommandSource(join(registryDir, 'migrate_report.go')));
      migrate = report.includes('"report-file"');
    }
  }
  return { gc, migrate };
}

function warnBeforeConfirmedGC(manual) {
  // Synced manual pages can contain standalone confirmed-GC examples.
  return manual.replace(/^(`{3,})[^\S\r\n]*[^\r\n]*(\r?\n)([\s\S]*?)^\1[^\S\r\n]*(?=\r?$)/gm,
    (block, _fence, newline, commands) => {
      const joined = commands.replace(/#[^\r\n]*/g, ' ').replace(/\\\r?\n/g, ' ').replace(/\s+/g, ' ');
      if (!/(^| )ac adm registry gc( [^-][^ ]*)* --confirm(=true)?( |$)/.test(joined)) {
        return block;
      }
      return [
        '> **Warning:** Confirmed garbage collection permanently removes unreferenced blobs.',
        '> [Prepare Registry garbage collection](../../../configure/registry/managing_access_and_cleanup.mdx#run-registry-garbage-collection)',
        '> to verify the target Pod, enable read-only mode, and stop concurrent writes.',
        '',
        block,
      ].join(newline);
    });
}

function addRegistryGuidance(manual, { gc, migrate }, filename = ADMIN_REFERENCE) {
  if (gc) manual = warnBeforeConfirmedGC(manual);
  if (filename !== ADMIN_REFERENCE || (!gc && !migrate)) return manual;
  const guidance = [
    ...REGISTRY_GUIDANCE,
    '',
    ...(gc ? REGISTRY_GC_GUIDANCE : []),
    ...(migrate ? REGISTRY_MIGRATE_GUIDANCE : []),
  ];
  return `${manual.trimEnd()}\n\n${guidance.join('\n')}\n`;
}

async function checkGitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
  } catch (error) {
    throw new Error('Git is not available. Please install git first.');
  }
}

async function cloneACRepo(branch = 'release-1.0') {
  console.log(`Cloning AC repository from ${AC_REPO_URL} (branch: ${branch})...`);
  
  // Ensure local directory exists
  const localDir = join(projectRoot, 'local');
  try {
    await fs.mkdir(localDir, { recursive: true });
  } catch (error) {
    // Ignore error if directory already exists
  }
  
  // Remove temp directory if it exists
  try {
    await fs.rm(TEMP_DIR, { recursive: true, force: true });
  } catch (error) {
    // Ignore error if directory doesn't exist
  }

  try {
    execFileSync('git', ['clone', '--depth=1', '--branch', branch, '--', AC_REPO_URL, TEMP_DIR], {
      stdio: 'inherit',
      timeout: 60000 // 60 second timeout
    });
    console.log('Repository cloned successfully.');
  } catch (error) {
    if (error.message.includes('Authentication failed')) {
      throw new Error(`Authentication failed for ${AC_REPO_URL}. Please ensure you have access to the repository and your git credentials are configured properly.`);
    } else if (error.code === 'ETIMEDOUT') {
      throw new Error(`Git clone operation timed out. Please check your network connection and try again.`);
    } else {
      throw new Error(`Failed to clone repository: ${error.message}`);
    }
  }
}

async function checkManualDirectory() {
  try {
    const stats = await fs.stat(AC_MANUAL_SOURCE);
    if (!stats.isDirectory()) {
      throw new Error(`${AC_MANUAL_SOURCE} is not a directory`);
    }
  } catch (error) {
    throw new Error(`Manual directory not found at ${AC_MANUAL_SOURCE}: ${error.message}`);
  }
}

async function removeNumberPrefixes(files) {
  const processedFiles = [];
  
  for (const file of files) {
    if (file.endsWith('.md') || file.endsWith('.mdx')) {
      // Remove number prefix pattern like "01_", "02_", etc.
      const newName = file.replace(/^\d+_/, '');
      processedFiles.push({
        originalName: file,
        newName: newName,
        shouldRename: file !== newName
      });
    } else {
      // Keep non-markdown files as-is
      processedFiles.push({
        originalName: file,
        newName: file,
        shouldRename: false
      });
    }
  }
  
  return processedFiles;
}

async function ensureTargetDirectory() {
  try {
    await fs.mkdir(AC_DOCS_TARGET, { recursive: true });
    console.log(`Ensured target directory exists: ${AC_DOCS_TARGET}`);
  } catch (error) {
    throw new Error(`Failed to create target directory: ${error.message}`);
  }
}

async function copyAndRenameFiles(registryCapabilities) {
  console.log('Reading manual directory...');
  
  const files = await fs.readdir(AC_MANUAL_SOURCE);
  const processedFiles = await removeNumberPrefixes(files);
  
  console.log(`Found ${files.length} files in manual directory.`);
  
  // Ensure target directory exists
  await ensureTargetDirectory();
  
  // Remove existing files in target directory (except index.mdx)
  try {
    const existingFiles = await fs.readdir(AC_DOCS_TARGET);
    for (const file of existingFiles) {
      if (file !== 'index.mdx') {
        await fs.rm(join(AC_DOCS_TARGET, file), { recursive: true, force: true });
        console.log(`Removed existing file: ${file}`);
      }
    }
  } catch (error) {
    // Ignore if target directory is empty or doesn't exist
  }
  
  // Copy and rename files
  for (const fileInfo of processedFiles) {
    const sourcePath = join(AC_MANUAL_SOURCE, fileInfo.originalName);
    const targetPath = join(AC_DOCS_TARGET, fileInfo.newName);
    
    try {
      const stats = await fs.stat(sourcePath);
      
      if (stats.isFile()) {
        const manual = await fs.readFile(sourcePath, 'utf8');
        await fs.writeFile(targetPath, addRegistryGuidance(manual, registryCapabilities, fileInfo.newName), 'utf8');
        if (fileInfo.shouldRename) {
          console.log(`Copied and renamed: ${fileInfo.originalName} -> ${fileInfo.newName}`);
        } else {
          console.log(`Copied: ${fileInfo.originalName}`);
        }
      } else if (stats.isDirectory()) {
        // Copy directory recursively
        await fs.cp(sourcePath, targetPath, { recursive: true });
        console.log(`Copied directory: ${fileInfo.originalName}`);
      }
    } catch (error) {
      console.error(`Failed to copy ${fileInfo.originalName}: ${error.message}`);
    }
  }
}

async function cleanup() {
  console.log('Cleaning up temporary files...');
  try {
    await fs.rm(TEMP_DIR, { recursive: true, force: true });
    console.log('Cleanup completed.');
  } catch (error) {
    console.warn(`Warning: Failed to cleanup temp directory: ${error.message}`);
  }
}

async function main() {
  const branch = process.argv[2] || 'release-1.0';
  
  try {
    console.log('Starting AC manual update process...');
    
    await checkGitAvailable();
    await cloneACRepo(branch);
    await checkManualDirectory();
    const registryCapabilities = await readRegistryCapabilities(TEMP_DIR);
    await copyAndRenameFiles(registryCapabilities);
    await cleanup();
    
    console.log('✅ AC manual update completed successfully!');
    console.log(`📁 Files have been copied to: ${AC_DOCS_TARGET}`);
    
  } catch (error) {
    console.error('❌ Error during AC manual update:', error.message);
    
    // Attempt cleanup even if there was an error
    try {
      await cleanup();
    } catch (cleanupError) {
      console.warn('Warning: Failed to cleanup after error:', cleanupError.message);
    }
    
    process.exit(1);
  }
}

// Run the script if called directly
if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}

export { addRegistryGuidance, readRegistryCapabilities, main };
