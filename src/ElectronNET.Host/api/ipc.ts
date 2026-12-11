import type { Socket } from "socket.io";
import { ipcMain, BrowserWindow, BrowserView, Menu } from "electron";

let electronSocket: Socket;

// Each invoke carries a request id that .NET sends back, so replies can't reach the wrong caller.
// Calls on one channel still run in order, because handlers such as settings writes rely on it
// and several renderers (windows) can't coordinate that themselves. Limit both the wait for a turn
// and the wait for a reply. A response deadline does not cancel work already dispatched to .NET.
const HANDLE_TURN_TIMEOUT_MS = 30000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 120000;
const registeredInvokeChannels = new Set<string>();

interface PendingInvoke {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

let lastRequestId = 0;

function waitForTurn(previous: Promise<unknown>): Promise<unknown> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, HANDLE_TURN_TIMEOUT_MS);
  });
  return Promise.race([previous, timeout]).finally(() => clearTimeout(timer));
}

export = (socket: Socket) => {
  electronSocket = socket;
  const pendingInvokes = new Map<string, PendingInvoke>();
  const handleQueues = new Map<string, Promise<unknown>>();
  const replyChannels = new Set<string>();

  function takePendingInvoke(requestId: string): PendingInvoke | undefined {
    const pending = pendingInvokes.get(requestId);
    pendingInvokes.delete(requestId);
    clearTimeout(pending?.timer);
    return pending;
  }

  socket.on("disconnect", () => {
    for (const requestId of pendingInvokes.keys()) {
      takePendingInvoke(requestId)?.reject(new Error("ERR_IPC_BRIDGE_DISCONNECTED"));
    }
    handleQueues.clear();
  });

  socket.on("registerIpcMainChannel", (channel) => {
    ipcMain.on(channel, (event, args) => {
      electronSocket.emit(channel, [event.preventDefault(), args]);
    });
  });

  socket.on("registerSyncIpcMainChannel", (channel) => {
    ipcMain.on(channel, (event, args) => {
      const x = <any>socket;
      x.removeAllListeners(channel + "Sync");
      socket.on(channel + "Sync", (result) => {
        event.returnValue = result;
      });

      electronSocket.emit(channel, [event.preventDefault(), args]);
    });
  });

  socket.on("registerOnceIpcMainChannel", (channel) => {
    ipcMain.once(channel, (event, args) => {
      electronSocket.emit(channel, [event.preventDefault(), args]);
    });
  });

  socket.on("removeAllListenersIpcMainChannel", (channel) => {
    ipcMain.removeAllListeners(channel);
  });

  socket.on("sendToIpcRenderer", (browserWindow, channel, data) => {
    const window = BrowserWindow.fromId(browserWindow.id);

    if (window) {
      window.webContents.send(channel, ...data);
    }
  });

  socket.on("sendToIpcRendererBrowserView", (id, channel, data) => {
    const browserViews: BrowserView[] = (global["browserViews"] =
      global["browserViews"] || []) as BrowserView[];
    let view: BrowserView = null;
    for (let i = 0; i < browserViews.length; i++) {
      if (browserViews[i]["id"] === id) {
        view = browserViews[i];
        break;
      }
    }

    if (view) {
      view.webContents.send(channel, ...data);
    }
  });

  socket.on("registerHandleIpcMainChannel", (channel: string, responseTimeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS) => {
    if (!replyChannels.has(channel)) {
      replyChannels.add(channel);
      socket.on(channel + "Handle", (requestId: string, result: unknown) => {
        takePendingInvoke(requestId)?.resolve(result);
      });
      socket.on(channel + "HandleError", (requestId: string, message: string) => {
        takePendingInvoke(requestId)?.reject(new Error(message));
      });
    }
    if (registeredInvokeChannels.has(channel)) ipcMain.removeHandler(channel);
    registeredInvokeChannels.add(channel);

    ipcMain.handle(channel, (event, args) => {
      const previous = handleQueues.get(channel) ?? Promise.resolve();
      const current = waitForTurn(previous).then(
        () =>
          new Promise((resolve, reject) => {
            if (!socket.connected) {
              reject(new Error("ERR_IPC_BRIDGE_DISCONNECTED"));
              return;
            }
            const requestId = `r${++lastRequestId}`;
            const pending: PendingInvoke = { resolve, reject };
            pendingInvokes.set(requestId, pending);
            if (responseTimeoutMs > 0) {
              pending.timer = setTimeout(() => {
                takePendingInvoke(requestId)?.reject(new Error("ERR_IPC_RESPONSE_TIMEOUT"));
              }, responseTimeoutMs);
            }
            try {
              socket.emit(channel, [event.preventDefault(), args, requestId]);
            } catch (error) {
              takePendingInvoke(requestId)?.reject(error instanceof Error ? error : new Error(String(error)));
            }
          }),
      );
      // A failed call only fails its own caller, not the ones queued behind it
      const tail = current.catch(() => undefined);
      handleQueues.set(channel, tail);
      void tail.then(() => {
        if (handleQueues.get(channel) === tail) handleQueues.delete(channel);
      });
      return current;
    });
  });

  socket.on("registerHandleOnceIpcMainChannel", (channel) => {
    ipcMain.handleOnce(channel, (event, args) => {
      return new Promise((resolve, _reject) => {
        socket.removeAllListeners(channel + "HandleOnce");
        socket.once(channel + "HandleOnce", (result) => {
          resolve(result);
        });
        electronSocket.emit(channel, [event.preventDefault(), args]);
      });
    });
  });

  socket.on("removeHandlerIpcMainChannel", (channel) => {
    registeredInvokeChannels.delete(channel);
    ipcMain.removeHandler(channel);
  });

  // Integration helpers: programmatically click menu items from renderer tests
  ipcMain.on("integration-click-application-menu", (event, id: string) => {
    try {
      const menu = Menu.getApplicationMenu();
      const mi = menu ? menu.getMenuItemById(id) : null;
      if (mi && typeof (mi as any).click === "function") {
        const bw = BrowserWindow.fromWebContents(event.sender);
        (mi as any).click(undefined, bw, undefined);
      }
    } catch {
      /* ignore */
    }
  });

  ipcMain.on(
    "integration-click-context-menu",
    (event, windowId: number, id: string) => {
      try {
        const entries = (global as any)["contextMenuItems"] || [];
        const entry = entries.find((x: any) => x.browserWindowId === windowId);
        const mi = entry?.menu?.items?.find((i: any) => i.id === id);
        if (mi && typeof (mi as any).click === "function") {
          const bw = BrowserWindow.fromId(windowId);
          (mi as any).click(undefined, bw, undefined);
        }
      } catch {
        /* ignore */
      }
    },
  );
};
