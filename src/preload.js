const { contextBridge, ipcRenderer } = require('electron');

async function invoke(channel, input) {
  const result = await ipcRenderer.invoke(channel, input);
  if (result.error) throw new Error(result.error);
  return result.value;
}

contextBridge.exposeInMainWorld('bridge', {
  init: () => invoke('app:init'),
  save: input => invoke('app:save', input),
  profiles: () => invoke('oci:profiles'),
  regions: input => invoke('oci:regions', input),
  compartments: input => invoke('oci:compartments', input),
  bastions: input => invoke('oci:bastions', input),
  instances: input => invoke('oci:instances', input),
  start: input => invoke('tunnel:start', input),
  stop: protocol => invoke('tunnel:stop', protocol),
  copy: protocol => invoke('tunnel:copy', protocol),
  openRdp: () => invoke('tunnel:rdp'),
  onState: callback => ipcRenderer.on('tunnel:state', (_event, state) => callback(state)),
});
