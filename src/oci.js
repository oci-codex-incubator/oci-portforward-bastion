const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { isIP } = require('node:net');
const { homedir } = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const regionPattern = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;
const ocid = (value, type) => typeof value === 'string' &&
  new RegExp('^ocid1\\.' + type + '\\.[a-zA-Z0-9_.-]+$').test(value);
const nameOrder = (a, b) => a.name.localeCompare(b.name);
const options = { timeout: 25_000, maxBuffer: 32 * 1024 * 1024 };

function listData(response) {
  // OCI CLI omits "data" when the service returns an empty list.
  const items = response?.data ?? [];
  if (!Array.isArray(items)) throw new Error('OCI CLI returned an unexpected list response.');
  return items;
}

function parseProfiles(contents) {
  const sections = new Map([['DEFAULT', {}]]);
  let section = sections.get('DEFAULT');
  for (const line of contents.split(/\r?\n/)) {
    const heading = line.match(/^\s*\[([^\]]+)\]\s*(?:[#;].*)?$/);
    if (heading) {
      section = sections.get(heading[1]) || {};
      sections.set(heading[1], section);
      continue;
    }
    const entry = line.match(/^\s*(region|tenancy|security_token_file)\s*[=:]\s*(.*?)\s*$/i);
    if (entry) section[entry[1].toLowerCase()] = entry[2];
  }
  const defaults = sections.get('DEFAULT');
  return [...sections].flatMap(([name, own]) => {
    const tenancy = own.tenancy || defaults.tenancy;
    if (!ocid(tenancy, 'tenancy')) return [];
    const region = own.region || defaults.region || '';
    return [{ name, tenancy, region, token: Boolean(own.security_token_file || defaults.security_token_file) }];
  });
}

class Oci {
  constructor() {
    const config = process.env.OCI_CLI_CONFIG_FILE || '~/.oci/config';
    this.config = config.startsWith('~/') ? path.join(homedir(), config.slice(2)) : path.resolve(config);
    this.env = {
      ...process.env,
      PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':'),
    };
  }

  async profiles() {
    let contents;
    try {
      contents = await readFile(this.config, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('No OCI CLI config found. Run oci setup config or oci session authenticate, then refresh.');
      throw error;
    }
    const profiles = parseProfiles(contents);
    if (!profiles.length) throw new Error('No OCI profiles with a tenancy were found in your CLI config.');
    return profiles;
  }

  async context({ profile, region }) {
    const selected = (await this.profiles()).find(({ name }) => name === profile);
    if (!selected) throw new Error('Select a profile from your OCI CLI config.');
    const effectiveRegion = region || selected.region;
    if (!regionPattern.test(effectiveRegion)) throw new Error('Select an OCI region.');
    return { ...selected, region: effectiveRegion };
  }

  async run(context, args) {
    const flags = [
      '--config-file', this.config, '--profile', context.name, '--region', context.region,
      '--output', 'json', '--connection-timeout', '8',
      '--read-timeout', '15', '--no-retry',
    ];
    const auth = process.env.OCI_CLI_AUTH || (context.token ? 'security_token' : '');
    if (auth) flags.push('--auth', auth);
    try {
      const { stdout } = await exec('oci', [...args, ...flags], { ...options, env: this.env });
      return stdout.trim() ? JSON.parse(stdout) : {};
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('OCI CLI was not found. Install it with Homebrew, then refresh.');
      if (error.killed) throw new Error('OCI CLI timed out. Check your network and try again.');
      const stderr = error.stderr || '';
      const start = stderr.indexOf('ServiceError:');
      if (start !== -1) {
        const details = stderr.slice(start + 'ServiceError:'.length).trim();
        try {
          const { code, message, status } = JSON.parse(details);
          if (status === 401 && auth === 'security_token') {
            throw new Error('OCI rejected the session token. Refresh your CLI session or authenticate again, then retry.');
          }
          const serviceError = new Error([code, message].filter(Boolean).join(' · ') || 'OCI rejected the request.');
          serviceError.status = status;
          throw serviceError;
        } catch (serviceError) {
          if (!(serviceError instanceof SyntaxError)) throw serviceError;
        }
      }
      throw new Error(stderr.trim().split('\n').slice(-5).join('\n').slice(0, 650) || 'OCI CLI returned an unexpected response.');
    }
  }

  async regions(input) {
    const context = await this.context(input);
    const result = await this.run(context, ['iam', 'region-subscription', 'list', '--tenancy-id', context.tenancy, '--all']);
    return listData(result).filter(item => item.status === 'READY').map(item => item['region-name']).sort();
  }

  async compartments(input) {
    const context = await this.context(input);
    const result = await this.run(context, [
      'iam', 'compartment', 'list', '--compartment-id', context.tenancy, '--all',
      '--compartment-id-in-subtree', 'true', '--access-level', 'ACCESSIBLE',
    ]);
    const compartments = listData(result);
    const entries = new Map(compartments.map(item => [item.id, item]));
    function label(item) {
      const parts = [item.name];
      const seen = new Set([item.id]);
      let parent = entries.get(item['compartment-id']);
      while (parent && !seen.has(parent.id)) {
        parts.unshift(parent.name);
        seen.add(parent.id);
        parent = entries.get(parent['compartment-id']);
      }
      return parts.join(' / ');
    }
    return [
      { id: context.tenancy, name: 'Tenancy root' },
      ...compartments.filter(item => item['lifecycle-state'] === 'ACTIVE')
        .map(item => ({ id: item.id, name: label(item) })).sort(nameOrder),
    ];
  }

  async resources(input, kind) {
    const context = await this.context(input);
    if (!ocid(input.compartment, '(?:compartment|tenancy)')) throw new Error('Select an OCI compartment.');
    const args = kind === 'bastion' ? ['bastion', 'bastion'] : ['compute', 'instance'];
    const result = await this.run(context, [...args, 'list', '--compartment-id', input.compartment, '--all', kind === 'bastion' ? '--bastion-lifecycle-state' : '--lifecycle-state', kind === 'bastion' ? 'ACTIVE' : 'RUNNING']);
    return listData(result).map(item => ({ id: item.id, name: item.name || item['display-name'] || item.id })).sort(nameOrder);
  }

  async primaryIP(context, instance, compartment) {
    const result = await this.run(context, [
      'compute', 'instance', 'list-vnics', '--instance-id', instance, '--compartment-id', compartment, '--all',
    ]);
    const primary = listData(result).find(item => item['is-primary']);
    if (isIP(primary?.['private-ip'] || '') !== 4) throw new Error('The instance has no IPv4 address on its primary VNIC.');
    return primary['private-ip'];
  }
}

module.exports = { Oci, ocid, regionPattern, exec };
