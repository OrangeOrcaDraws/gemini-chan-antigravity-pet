// A minimized host keeps the Windows taskbar button available while the overlays are hidden.
export function createTaskbarHost(BrowserWindow, { title, icon, onClick, onClose }) {
  const window = new BrowserWindow({
    width: 1, height: 1, title, icon, show: false, skipTaskbar: false,
    frame: false, transparent: true, backgroundColor: '#00000000', hasShadow: false, opacity: 0,
    resizable: false, maximizable: false, fullscreenable: false,
    webPreferences: { partition: 'taskbar-host', sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  let closing = false;
  window.on('restore', () => {
    if (closing || window.isDestroyed()) return;
    onClick();
    // Minimize after the restore event finishes.
    setTimeout(() => { if (!closing && !window.isDestroyed()) window.minimize(); }, 0);
  });
  window.on('close', event => {
    if (closing) return;
    event.preventDefault();
    onClose?.();
  });
  // Minimizing makes the hidden host appear in the taskbar.
  window.minimize();
  return {
    window,
    destroy() {
      closing = true;
      if (!window.isDestroyed()) window.destroy();
    }
  };
}
