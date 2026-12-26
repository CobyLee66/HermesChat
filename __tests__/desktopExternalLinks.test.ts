import type {BrowserWindow} from 'electron';

import {
  installExternalLinkHandlers,
  openExternalHttpUrl,
} from '../desktop/externalLinks';

const mockOpenExternal = jest.fn();

jest.mock('electron', () => ({
  shell: {openExternal: (url: string) => mockOpenExternal(url)},
}));

type WindowOpenHandler = (details: {url: string}) => {action: 'deny'};
type NavigateHandler = (
  event: {preventDefault: jest.Mock},
  url: string,
) => void;

function fakeWindow(currentUrl = 'http://127.0.0.1:5194/') {
  let windowOpenHandler: WindowOpenHandler | undefined;
  let navigateHandler: NavigateHandler | undefined;
  const webContents = {
    getURL: () => currentUrl,
    setWindowOpenHandler: (handler: WindowOpenHandler) => {
      windowOpenHandler = handler;
    },
    on: (event: string, handler: NavigateHandler) => {
      if (event === 'will-navigate') {
        navigateHandler = handler;
      }
    },
  };
  installExternalLinkHandlers(
    {webContents} as unknown as BrowserWindow,
    () => {},
  );
  return {
    openWindow: (url: string) => windowOpenHandler?.({url}),
    navigate: (url: string) => {
      const event = {preventDefault: jest.fn()};
      navigateHandler?.(event, url);
      return event;
    },
  };
}

beforeEach(() => {
  mockOpenExternal.mockReset();
  mockOpenExternal.mockResolvedValue(undefined);
});

describe('桌面外部链接', () => {
  it('仅把 http/https 交给系统浏览器', async () => {
    await expect(openExternalHttpUrl('https://example.com')).resolves.toBe(true);
    await expect(openExternalHttpUrl('http://example.com')).resolves.toBe(true);
    await expect(openExternalHttpUrl('file:///tmp/private')).resolves.toBe(false);
    expect(mockOpenExternal).toHaveBeenCalledTimes(2);
  });

  it('新窗口请求被拦截并交给系统浏览器', () => {
    const win = fakeWindow();
    expect(win.openWindow('https://example.com/docs')).toEqual({action: 'deny'});
    expect(mockOpenExternal).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('跨域同窗口导航被拦截，App 同源导航保留', () => {
    const win = fakeWindow();
    const external = win.navigate('https://example.com/docs');
    expect(external.preventDefault).toHaveBeenCalledTimes(1);
    expect(mockOpenExternal).toHaveBeenCalledWith('https://example.com/docs');

    const internal = win.navigate('http://127.0.0.1:5194/settings');
    expect(internal.preventDefault).not.toHaveBeenCalled();
    expect(mockOpenExternal).toHaveBeenCalledTimes(1);
  });
});
