const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const project = path.join(__dirname, '..');
const arch = process.env.BASTION_WINDOWS_ARCH || (process.platform === 'win32' ? process.arch : 'x64');
if (!['x64', 'arm64'].includes(arch)) throw new Error('Choose x64 or arm64 for the Windows build.');
const embedded = path.join(project, 'node_modules', 'electron', 'dist');
const archive = process.env.ELECTRON_ZIP;
const stage = fs.mkdtempSync(path.join(tmpdir(), 'bastion-windows-'));
const folder = 'Bastion Bridge';
const bundle = path.join(stage, folder);
const windows = process.platform === 'win32';
const dist = path.join(project, 'dist');
const filename = `Bastion-Bridge-win32-${arch}.zip`;
const output = path.join(dist, filename);

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: 'inherit', windowsHide: true });
}

try {
  if (archive) {
    fs.mkdirSync(bundle);
    run(windows ? 'tar.exe' : 'unzip', windows
      ? ['-xf', path.resolve(archive), '-C', bundle]
      : ['-q', path.resolve(archive), '-d', bundle], project);
  } else if (fs.existsSync(path.join(embedded, 'electron.exe'))) {
    fs.cpSync(embedded, bundle, { recursive: true });
  } else {
    throw new Error('Run npm install on Windows, or set ELECTRON_ZIP to the official Windows Electron archive.');
  }
  const executable = path.join(bundle, 'electron.exe');
  const binary = fs.readFileSync(executable);
  const machine = binary.readUInt16LE(binary.readUInt32LE(0x3c) + 4);
  if (machine !== { x64: 0x8664, arm64: 0xaa64 }[arch]) {
    throw new Error(`The Electron archive does not contain a Windows ${arch} executable.`);
  }

  const resources = path.join(bundle, 'resources');
  const app = path.join(resources, 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.rmSync(path.join(resources, 'default_app.asar'), { force: true });
  fs.cpSync(path.join(project, 'src'), path.join(app, 'src'), { recursive: true });
  fs.copyFileSync(path.join(project, 'package.json'), path.join(app, 'package.json'));
  fs.renameSync(executable, path.join(bundle, 'Bastion Bridge.exe'));

  const stagedArchive = path.join(stage, filename);
  run(windows ? 'tar.exe' : 'zip', windows
    ? ['-a', '-cf', stagedArchive, folder]
    : ['-q', '-r', stagedArchive, folder], stage);
  fs.mkdirSync(dist, { recursive: true });
  fs.copyFileSync(stagedArchive, output);
  console.log(`Built ${output}`);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
