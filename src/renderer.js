const api = window.bridge;
const el = id => document.getElementById(id);
const fields = {
  profile: el('profile'),
  region: el('region'),
  bastionCompartment: el('bastion-compartment'),
  bastion: el('bastion'),
  targetCompartment: el('target-compartment'),
  instance: el('instance'),
};
const options = {};
const requests = {};
const errors = new Map();
const transport = {
  localPort: el('local-port'),
  targetPort: el('target-port'),
  username: el('username'),
};
const placeholders = {
  profile: 'Select a profile',
  region: 'Select a region',
  bastionCompartment: 'Select a compartment',
  bastion: 'No active bastions',
  targetCompartment: 'Select a compartment',
  instance: 'No running instances',
};
const phases = {
  idle: 'Disconnected', starting: 'Connecting', active: 'Connected',
  stopping: 'Disconnecting', expired: 'Expired', error: 'Connection failed',
};
const defaults = { ssh: { targetPort: '22', localPort: '2222' }, rdp: { targetPort: '3389', localPort: '13389' } };
const sessionCard = document.querySelector('.session');
let draft;
let drafts;
const sessions = { ssh: { phase: 'idle' }, rdp: { phase: 'idle' } };
const actionErrors = {};
const copied = {};
const copyTimers = {};
const waiting = new Set();
let latestSave = 0;
let contextRefresh = 0;
let refreshing = false;

function ready() {
  return Boolean(draft.profile && draft.region && draft.bastion?.id && draft.instance?.id && draft.targetCompartment?.id);
}

function locked() {
  return waiting.has(draft.protocol) || ['starting', 'active', 'stopping'].includes(sessions[draft.protocol].phase);
}

function renderSelect(key) {
  const select = fields[key];
  const isText = key === 'region' || key === 'profile';
  const selected = isText ? draft[key] : draft[key]?.id;
  const latest = options[key] || [];
  const items = selected && !latest.some(item => item.id === selected)
    ? [isText ? { id: selected, name: selected } : draft[key], ...latest]
    : latest;
  const request = requests[key];
  let placeholder = placeholders[key];
  if (request) placeholder = 'Loading…';
  else if (errors.has(key)) placeholder = 'Could not load';
  else if (items.length) {
    if (key === 'bastion') placeholder = 'Select a bastion';
    if (key === 'instance') placeholder = 'Select an instance';
  } else if (key === 'bastion' && !draft.bastionCompartment) placeholder = 'Select a compartment first';
  else if (key === 'instance' && !draft.targetCompartment) placeholder = 'Select a compartment first';
  select.replaceChildren(new Option(placeholder, '', !selected, !selected));
  select.options[0].disabled = true;
  for (const item of items) select.add(new Option(item.name, item.id, false, selected === item.id));
  select.disabled = locked() || Boolean(request) || !items.length;
}

function renderBrowse() {
  for (const key of Object.keys(fields)) renderSelect(key);
  const note = el('browse-note');
  note.hidden = errors.size === 0;
  note.textContent = [...new Set(errors.values())].join('\n');
  el('refresh').disabled = refreshing || locked();
}

function renderTransport() {
  el('ssh').checked = draft.protocol === 'ssh';
  el('rdp').checked = draft.protocol === 'rdp';
  for (const protocol of ['ssh', 'rdp']) {
    const phase = waiting.has(protocol) ? 'starting' : sessions[protocol].phase;
    el(protocol + '-indicator').dataset.phase = phase;
    el(protocol).setAttribute('aria-label', `${protocol.toUpperCase()} · ${phases[phase]}`);
  }
  el('user-field').hidden = draft.protocol !== 'ssh';
  for (const [key, input] of Object.entries(transport)) {
    if (input.value !== draft[key]) input.value = draft[key];
    input.disabled = locked();
  }
}

function timeLeft(session) {
  const seconds = Math.max(0, Math.ceil((session.expires - Date.now()) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = String(Math.floor(seconds / 60) % 60).padStart(2, '0');
  const remainder = String(seconds % 60).padStart(2, '0');
  return hours ? `${hours}:${minutes}:${remainder}` : `${minutes}:${remainder}`;
}

function renderSessionNote() {
  const session = sessions[draft.protocol];
  let detail = session.detail;
  if (session.phase === 'active') {
    detail = `${session.protocol.toUpperCase()} to ${session.privateIP}:${session.targetPort} · ${timeLeft(session)} remaining`;
  } else if (session.phase === 'expired') {
    detail = 'The OCI session expired. Start again to create a new session.';
  }
  el('session-note').textContent = actionErrors[draft.protocol] || detail ||
    (ready() ? 'Start a new OCI Bastion session with these settings.' : 'Select a bastion and instance to start.');
}

function renderSession() {
  const protocol = draft.protocol;
  const session = sessions[protocol];
  const waitingToStart = waiting.has(protocol);
  const phase = waitingToStart ? 'starting' : session.phase;
  const active = phase === 'active';
  sessionCard.dataset.phase = actionErrors[protocol] ? 'error' : phase;
  el('status-label').textContent = phases[phase];
  el('connect').hidden = ['active', 'starting', 'stopping'].includes(phase);
  el('connect').disabled = !ready();
  el('connect-label').textContent = ['expired', 'error'].includes(phase) ? 'Start again' : 'Start tunnel';
  el('disconnect').hidden = !active && phase !== 'starting';
  el('disconnect').disabled = waitingToStart;
  el('disconnect').textContent = active ? 'Disconnect' : 'Cancel';
  el('copy').hidden = !active;
  el('copy').textContent = copied[protocol] ? 'Copied' : session.protocol === 'rdp' ? 'Copy address' : 'Copy SSH command';
  el('open-rdp').hidden = !active || session.protocol !== 'rdp';
  el('exchange-note').hidden = !active || !session.classicalKex;
  const port = document.createElement('span');
  port.textContent = active ? session.endpoint.slice('127.0.0.1'.length) : ':—';
  el('endpoint').replaceChildren('127.0.0.1', port);
  renderSessionNote();
}

function render() {
  if (!draft) return;
  renderBrowse();
  renderTransport();
  renderSession();
}

async function save() {
  const revision = ++latestSave;
  try {
    await api.save(draft);
    if (revision === latestSave) el('storage').lastChild.textContent = 'Settings saved on this Mac';
  } catch (error) {
    if (revision === latestSave) el('storage').lastChild.textContent = error.message;
  }
}

function clear(...keys) {
  for (const key of keys) {
    delete requests[key];
    delete options[key];
    errors.delete(key);
  }
}

async function load(keys, fetch, apply) {
  const request = Symbol();
  for (const key of keys) {
    requests[key] = request;
    errors.delete(key);
  }
  renderBrowse();
  try {
    const data = await fetch();
    if (keys.some(key => requests[key] !== request)) return;
    for (const key of keys) options[key] = data;
    apply?.(data);
    return data;
  } catch (error) {
    for (const key of keys) {
      if (requests[key] === request) errors.set(key, error.message);
    }
  } finally {
    for (const key of keys) {
      if (requests[key] === request) delete requests[key];
    }
    render();
  }
}

function currentContext() {
  return { profile: draft.profile, region: draft.region };
}

async function loadResources() {
  const context = currentContext();
  if (!context.region || !context.profile) return;
  const jobs = [];
  if (draft.bastionCompartment) {
    const compartment = draft.bastionCompartment.id;
    jobs.push(load(['bastion'], () => api.bastions({ ...context, compartment })));
  }
  if (draft.targetCompartment) {
    const compartment = draft.targetCompartment.id;
    jobs.push(load(['instance'], () => api.instances({ ...context, compartment })));
  }
  await Promise.all(jobs);
}

async function loadCompartments() {
  const owner = draft;
  const context = currentContext();
  if (!context.region || !context.profile) return;
  await load(['bastionCompartment', 'targetCompartment'], () => api.compartments(context), data => {
    if ((!draft.bastionCompartment || !draft.targetCompartment) && data.length) {
      draft.bastionCompartment ||= data[0];
      draft.targetCompartment ||= draft.bastionCompartment;
      void save();
    }
  });
  if (draft === owner && draft.profile === context.profile && draft.region === context.region) await loadResources();
}

async function loadCloud() {
  const context = currentContext();
  if (!context.profile) return;
  await Promise.all([
    load(['region'], async () => (await api.regions(context)).map(id => ({ id, name: id })), list => {
      if (!draft.region && list.length) {
        draft.region = list[0].id;
        void save();
        void loadCompartments();
      }
    }),
    loadCompartments(),
  ]);
}

async function refresh() {
  const sequence = ++contextRefresh;
  refreshing = true;
  try {
    const profiles = await load(['profile'], async () =>
      (await api.profiles()).map(item => ({ id: item.name, name: item.name, region: item.region })), list => {
      if (!draft.profile) {
        const initial = list.find(item => item.id === 'DEFAULT') || list[0];
        draft.profile = initial.id;
        draft.region = initial.region;
        void save();
      }
    });
    if (sequence === contextRefresh && profiles) await loadCloud();
  } finally {
    if (sequence === contextRefresh) {
      refreshing = false;
      render();
    }
  }
}

for (const [key, select] of Object.entries(fields)) {
  select.addEventListener('change', () => {
    const selected = (options[key] || []).find(item => item.id === select.value);
    if (!selected || locked()) return;
    delete actionErrors[draft.protocol];
    if (key === 'profile' || key === 'region') {
      draft[key] = selected.id;
      draft.bastionCompartment = draft.targetCompartment = draft.bastion = draft.instance = null;
      clear('bastionCompartment', 'targetCompartment', 'bastion', 'instance');
      if (key === 'profile') {
        draft.region = selected.region;
        clear('region');
        void loadCloud();
      } else {
        void loadCompartments();
      }
    } else {
      draft[key] = selected;
      if (key === 'bastionCompartment' || key === 'targetCompartment') {
        const resource = key === 'bastionCompartment' ? 'bastion' : 'instance';
        draft[resource] = null;
        clear(resource);
        const context = currentContext();
        const fetch = resource === 'bastion' ? api.bastions : api.instances;
        void load([resource], () => fetch({ ...context, compartment: selected.id }));
      }
    }
    void save();
    render();
  });
}

for (const [key, input] of Object.entries(transport)) {
  input.addEventListener('input', () => {
    draft[key] = input.value;
    delete actionErrors[draft.protocol];
    void save();
    renderSession();
  });
}

function newDraft(protocol, previous = {}) {
  return {
    protocol,
    ...defaults[protocol],
    username: 'opc',
    profile: previous.profile || '',
    region: previous.region || '',
    bastionCompartment: previous.bastionCompartment || null,
    targetCompartment: previous.targetCompartment || null,
    bastion: previous.bastion || null,
    instance: null,
  };
}

for (const input of document.querySelectorAll('[name="protocol"]')) {
  input.addEventListener('change', () => {
    const protocol = input.value;
    if (draft.protocol === protocol) return;
    drafts[protocol] ||= newDraft(protocol, draft);
    draft = drafts[protocol];
    clear(...Object.keys(fields));
    void save();
    void refresh();
    render();
  });
}

api.onState(({ protocol, state }) => {
  sessions[protocol] = state;
  copied[protocol] = false;
  render();
});
el('refresh').addEventListener('click', () => void refresh());
el('connect').addEventListener('click', async () => {
  if (locked() || !ready()) return;
  const { protocol } = draft;
  const selection = draft;
  waiting.add(protocol);
  delete actionErrors[protocol];
  render();
  try {
    await api.start(selection);
  } catch (error) {
    actionErrors[protocol] = error.message;
  } finally {
    waiting.delete(protocol);
    render();
  }
});
el('disconnect').addEventListener('click', () => {
  const { protocol } = draft;
  delete actionErrors[protocol];
  void api.stop(protocol).catch(error => { actionErrors[protocol] = error.message; render(); });
});
el('copy').addEventListener('click', async () => {
  const { protocol } = draft;
  try {
    await api.copy(protocol);
    copied[protocol] = true;
    delete actionErrors[protocol];
    renderSession();
    clearTimeout(copyTimers[protocol]);
    copyTimers[protocol] = setTimeout(() => { copied[protocol] = false; renderSession(); }, 1600);
  } catch (error) {
    actionErrors[protocol] = error.message;
    renderSession();
  }
});
el('open-rdp').addEventListener('click', async () => {
  delete actionErrors.rdp;
  try {
    await api.openRdp();
  } catch (error) {
    actionErrors.rdp = error.message;
  }
  renderSession();
});

async function init() {
  try {
    const initial = await api.init();
    drafts = initial.drafts;
    Object.assign(sessions, initial.sessions);
    draft = drafts[initial.selected] ||= newDraft(initial.selected);
    render();
    await refresh();
    setInterval(() => {
      if (sessions[draft.protocol].phase === 'active') renderSessionNote();
    }, 1000);
  } catch (error) {
    el('session-note').textContent = error.message;
    el('connect').disabled = true;
    el('refresh').disabled = true;
    el('ssh').disabled = el('rdp').disabled = true;
  }
}
void init();
