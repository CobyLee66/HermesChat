import {shell, type BrowserWindow} from 'electron';

export function openExternalHttpUrl(url: string): Promise<boolean> {
  if (!/^https?:\/\//i.test(url)) {
    return Promise.resolve(false);
  }
  return shell.openExternal(url).then(() => true);
}

export function installExternalLinkHandlers(
  win: BrowserWindow,
  onError: (error: unknown) => void,
): void {
  const openExternal = (url: string) => {
    openExternalHttpUrl(url).catch(onError);
  };

  win.webContents.setWindowOpenHandler(({url}) => {
    openExternal(url);
    return {action: 'deny'};
  });

  win.webContents.on('will-navigate', (event, url) => {
    let sameOrigin = false;
    try {
      sameOrigin =
        new URL(url).origin === new URL(win.webContents.getURL()).origin;
    } catch {
      // 非标准 URL 交给 Electron 默认导航错误处理
      return;
    }
    if (sameOrigin || !/^https?:\/\//i.test(url)) {
      return;
    }
    event.preventDefault();
    openExternal(url);
  });
}
