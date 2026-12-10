// Windows のタスクバーボタン専用ウィンドウ。
// オーバーレイは focusable: false のためタスクバーからクリックしても反応できず、
// 非表示にするとボタン自体も消えてしまう。そこで常に最小化された不可視ウィンドウに
// ボタンを持たせ、クリックで復元されたらトグルを呼んですぐ最小化に戻す。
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
    // restore の処理が終わってから最小化に戻す。
    setTimeout(() => { if (!closing && !window.isDestroyed()) window.minimize(); }, 0);
  });
  window.on('close', event => {
    if (closing) return;
    event.preventDefault();
    onClose?.();
  });
  // 非表示のウィンドウでも minimize() で「最小化状態で表示」になり、タスクバーにボタンが出る。
  window.minimize();
  return {
    window,
    destroy() {
      closing = true;
      if (!window.isDestroyed()) window.destroy();
    }
  };
}
