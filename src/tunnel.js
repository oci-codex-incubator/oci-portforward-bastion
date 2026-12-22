const { spawn } = require('node:child_process');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const net = require('node:net');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { exec, ocid } = require('./oci');

const isWindows = process.platform === 'win32';
const openSshPath = isWindows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH') : '/usr/bin';
const ssh = path.join(openSshPath, isWindows ? 'ssh.exe' : 'ssh');
const sshKeygen = path.join(openSshPath, isWindows ? 'ssh-keygen.exe' : 'ssh-keygen');
const sshMissing = 'OpenSSH Client was not found. Enable the Windows OpenSSH Client optional feature, then retry.';

function port(value, auto = false) {
  const number = /^\d{1,5}$/.test(String(value)) ? Number(value) : -1;
  if (number === 0 && auto) return 0;
  if (number < (auto ? 1024 : 1) || number > 65535) {
    throw new Error(auto ? 'Enter a local port from 1024 to 65535, or 0 for automatic.' : 'Enter a target port from 1 to 65535.');
  }
  return number;
}

async function availablePort(requested) {
  const server = net.createServer();
  return new Promise((resolve, reject) => {
    server.once('error', error => reject(new Error(
      error.code === 'EADDRINUSE'
        ? `Local port ${requested} is in use. Choose another port or enter 0 for automatic.`
        : error.message,
    )));
    server.listen(requested, '127.0.0.1', () => {
      const { port: bound } = server.address();
      server.close(error => error ? reject(error) : resolve(bound));
    });
  });
}

function destination(session) {
  const command = session['ssh-metadata']?.command || '';
  const candidate = command.split(/\s+/).find(word => word.startsWith(session.id + '@'));
  const host = candidate?.slice(session.id.length + 1);
  if (!host || !/^host\.bastion\.[a-z0-9-]+\.[a-z0-9.-]+$/i.test(host)) {
    throw new Error('OCI did not return a recognized Bastion SSH endpoint.');
  }
  return candidate;
}

function sshFailure(stderr, code) {
  if (/no mutual signature algorithm/i.test(stderr)) {
    return new Error('OCI Bastion and OpenSSH could not agree on a signature algorithm for the session key.');
  }
  if (/Permission denied \(publickey\)/i.test(stderr)) {
    const error = new Error('OCI Bastion refused the temporary session key. The tunnel did not reach the VM.');
    error.code = 'BASTION_KEY_REJECTED';
    return error;
  }
  const detail = stderr.trim().split('\n')
    .filter(line => !/^(debug\d+:|Warning: Permanently added |\*\* )/.test(line))
    .slice(-4).join('\n').slice(-650);
  return new Error(detail || `OpenSSH closed (code ${code}).`);
}

class Tunnel {
  constructor(oci, knownHosts, publish) {
    this.oci = oci;
    this.knownHosts = knownHosts;
    this.publish = publish;
    this.state = { phase: 'idle' };
    this.run = null;
  }

  set(phase, fields = {}) {
    this.state = { phase, ...fields };
    this.publish(this.state);
  }

  start(draft) {
    if (this.run) throw new Error('A session is already in progress.');
    if (!ocid(draft.bastion?.id, 'bastion') || !ocid(draft.instance?.id, 'instance') ||
        !ocid(draft.targetCompartment?.id, '(?:compartment|tenancy)')) {
      throw new Error('Select a bastion, target compartment, and compute instance.');
    }
    if (!['ssh', 'rdp'].includes(draft.protocol)) throw new Error('Select SSH or RDP.');
    const targetPort = port(draft.targetPort);
    const requestedPort = port(draft.localPort, true);
    const username = draft.username.trim() || 'opc';
    if (draft.protocol === 'ssh' && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(username)) {
      throw new Error('Enter a valid SSH username.');
    }
    const run = { cancelled: false, draft, targetPort, requestedPort, username };
    this.run = run;
    this.set('starting', { detail: 'Checking OCI settings…' });
    run.setup = this.connect(run).catch(error => {
      if (run.cancelled) return;
      return this.finish(run, 'error', error.message);
    });
    return this.state;
  }

  async connect(run) {
    const { draft, targetPort, requestedPort, username } = run;
    const localPort = await availablePort(requestedPort);
    const context = await this.oci.context(draft);
    run.context = context;
    if (run.cancelled) return;
    const [privateIP, { data: bastion }] = await Promise.all([
      this.oci.primaryIP(context, draft.instance.id, draft.targetCompartment.id),
      this.oci.run(context, ['bastion', 'bastion', 'get', '--bastion-id', draft.bastion.id]),
    ]);
    if (run.cancelled) return;
    if (bastion['lifecycle-state'] !== 'ACTIVE') throw new Error('The selected bastion is no longer active.');
    const ttl = Math.min(10_800, Number(bastion['max-session-ttl-in-seconds'] ?? 10_800));
    if (!Number.isInteger(ttl) || ttl <= 0) throw new Error('OCI returned an invalid bastion session limit.');
    run.directory = await mkdtemp(path.join(isWindows ? tmpdir() : '/tmp', 'bastion-bridge-'));
    const socket = path.join(run.directory, 'ssh.sock');
    this.set('starting', { detail: 'Creating the OCI session…' });
    const requestedAt = Date.now();
    const { key, created } = await this.createSession(run, privateIP, ttl);
    if (!created && run.cancelled) return;
    if (!ocid(created?.id, 'bastionsession')) throw new Error('OCI did not return a session ID.');
    run.id = created.id;
    if (run.cancelled) return;

    let session = created;
    const deadline = Date.now() + 120_000;
    while (session['lifecycle-state'] !== 'ACTIVE') {
      if (!['CREATING', 'UPDATING'].includes(session['lifecycle-state'])) {
        throw new Error(session['lifecycle-details'] || 'OCI could not activate the session.');
      }
      if (Date.now() >= deadline) throw new Error('OCI took too long to activate the session.');
      await pause(2500);
      if (run.cancelled) return;
      ({ data: session } = await this.oci.run(context, ['bastion', 'session', 'get', '--session-id', run.id]));
      if (run.cancelled) return;
    }
    if (!session['ssh-metadata']?.command) {
      ({ data: session } = await this.oci.run(context, ['bastion', 'session', 'get', '--session-id', run.id]));
    }
    if (run.cancelled) return;
    const remote = destination(session);
    this.set('starting', { detail: 'Opening the local tunnel…' });
    const config = isWindows ? path.join(run.directory, 'ssh_config') : '/dev/null';
    if (isWindows) await writeFile(config, '');
    const knownHosts = (isWindows ? this.knownHosts.replaceAll('\\', '/') : this.knownHosts.replaceAll('\\', '\\\\')).replaceAll('"', '\\"');
    const args = [
      '-v', '-F', config, ...(isWindows ? [] : ['-M', '-S', socket]), '-N', '-T', '-i', key, '-p', '22',
      '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
      '-o', 'PreferredAuthentications=publickey',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=12',
      '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
      '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile="${knownHosts}"`,
      '-L', `127.0.0.1:${localPort}:${privateIP}:${targetPort}`, remote,
    ];
    for (const delay of [0, 2000, 4000]) {
      if (delay) {
        this.set('starting', { detail: 'Waiting for OCI Bastion to accept the session key…' });
        await pause(delay);
      }
      if (run.cancelled) return;
      try {
        await this.openSsh(run, args, socket, remote);
        break;
      } catch (error) {
        // A session can become ACTIVE before its key is accepted by the SSH endpoint.
        if (error.code !== 'BASTION_KEY_REJECTED' || delay === 4000) throw error;
      }
    }
    if (run.cancelled) return;
    const actualTtl = Number(session['session-ttl-in-seconds']) || ttl;
    const expires = (Date.parse(session['time-created']) || requestedAt) + actualTtl * 1000;
    if (expires <= Date.now()) throw new Error('The OCI session expired before the tunnel opened.');
    const endpoint = `127.0.0.1:${localPort}`;
    this.set('active', {
      endpoint, expires, protocol: draft.protocol, privateIP, targetPort,
      classicalKex: run.classicalKex,
      command: draft.protocol === 'ssh'
        ? `ssh -o HostKeyAlias=${draft.instance.id} -p ${localPort} ${username}@127.0.0.1`
        : endpoint,
    });
    run.timer = setTimeout(() => void this.finish(run, 'expired'), expires - Date.now());
  }

  async createSession(run, privateIP, ttl) {
    async function generateKey(algorithm) {
      const key = path.join(run.directory, algorithm[0]);
      await exec(sshKeygen, ['-q', '-t', ...algorithm, '-C', 'bastion-bridge', '-N', '', '-f', key],
        { timeout: 12_000, windowsHide: true }).catch(error => {
        if (isWindows && error.code === 'ENOENT') throw new Error(sshMissing);
        throw error;
      });
      return key;
    }
    const create = key => this.oci.run(run.context, [
      'bastion', 'session', 'create-port-forwarding', '--bastion-id', run.draft.bastion.id,
      '--ssh-public-key-file', key + '.pub', '--target-private-ip', privateIP,
      '--target-port', String(run.targetPort), '--session-ttl', String(ttl), '--display-name', 'Bastion-Bridge',
    ]);
    let key = await generateKey(['ed25519']);
    if (run.cancelled) return {};
    try {
      const { data: created } = await create(key);
      return { key, created };
    } catch (error) {
      if (error.status !== 400 || !/public[\s_-]*key|ed25519/i.test(error.message)) throw error;
    }
    if (run.cancelled) return {};
    key = await generateKey(['rsa', '-b', '3072']);
    if (run.cancelled) return {};
    const { data: created } = await create(key);
    return { key, created };
  }

  async openSsh(run, args, socket, remote) {
    const child = spawn(ssh, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    run.child = child;
    let stderr = '';
    let exit;
    let ready = false;
    let authenticated = false;
    let listening = false;
    child.stderr.on('data', data => {
      stderr = (stderr + data).slice(-4500);
      if (stderr.includes('not using a post-quantum key exchange')) run.classicalKex = true;
      if (isWindows) {
        authenticated ||= /Authenticated to |Authentication succeeded \(publickey\)/.test(stderr);
        listening ||= /new (?:\[)?port listener\b/.test(stderr);
      }
    });
    run.closed = new Promise(resolve => child.once('close', resolve));
    const ended = error => {
      exit = error;
      if (ready && !run.cancelled) void this.finish(run, 'error', error.message);
    };
    child.once('error', error => ended(isWindows && error.code === 'ENOENT' ? new Error(sshMissing) : error));
    child.once('close', code => ended(sshFailure(stderr, code)));
    const deadline = Date.now() + 18_000;
    while (!run.cancelled && !exit && Date.now() < deadline) {
      // Win32-OpenSSH does not support ControlMaster. Its listener message is emitted after bind succeeds.
      const check = isWindows ? authenticated && listening
        : await exec(ssh, ['-F', '/dev/null', '-S', socket, '-O', 'check', remote], { timeout: 1000 })
          .then(() => true, () => false);
      if (check && !exit && !run.cancelled) {
        ready = true;
        return;
      }
      await pause(150);
    }
    if (!run.cancelled) throw exit || new Error('The Bastion SSH connection timed out.');
  }

  stop() {
    const run = this.run;
    if (!run) return Promise.resolve(this.state);
    if (run.finishing) return run.finishing;
    return this.finish(run, 'idle', '', true);
  }

  finish(run, phase, detail = '', waitForSetup = false) {
    if (run.finishing) return run.finishing;
    run.cancelled = true;
    clearTimeout(run.timer);
    run.child?.kill();
    this.set('stopping', { detail: 'Closing the tunnel…' });
    run.finishing = (async () => {
      if (waitForSetup) await run.setup;
      if (run.closed) await run.closed;
      if (run.directory) await rm(run.directory, { recursive: true, force: true }).catch(() => {});
      let cleanup = '';
      if (run.id && phase !== 'expired') {
        await this.oci.run(run.context, ['bastion', 'session', 'delete', '--session-id', run.id, '--force'])
          .catch(() => { cleanup = 'The OCI session could remain until its time limit.'; });
      }
      this.run = null;
      this.set(phase, { detail: [detail, cleanup].filter(Boolean).join(' ') });
      return this.state;
    })();
    return run.finishing;
  }
}

module.exports = { Tunnel };
