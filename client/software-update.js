import {Capacitor, registerPlugin} from '@capacitor/core';

const android = registerPlugin('AppUpdates');
export async function updateBridge() {
  if (window.hanDesktop?.getUpdateInfo && window.hanDesktop?.installUpdate) {
    const info = await window.hanDesktop.getUpdateInfo();
    return {...info, install: () => window.hanDesktop.installUpdate()};
  }
  if (Capacitor.getPlatform() === 'android' && Capacitor.isPluginAvailable('AppUpdates')) {
    const info = await android.getVersion();
    return {...info, install: () => android.installLatest()};
  }
  return null;
}

export function newerVersion(candidate, current) {
  const valid = /^\d{1,5}(\.\d{1,5}){2}$/;
  if (!valid.test(candidate) || !valid.test(current)) return false;
  const versions = [candidate, current].map(version => version.split('.').map(Number));
  for (let i = 0; i < 3; i++) {
    if (versions[0][i] !== versions[1][i]) return versions[0][i] > versions[1][i];
  }
  return false;
}
