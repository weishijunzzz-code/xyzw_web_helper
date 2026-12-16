const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Adapt the browser token store to the client interface consumed by
 * NightmareRunner while preserving command-specific push listeners.
 * @param {object} tokenStore Browser token store.
 * @param {object} token Account record.
 * @param {Function} [sleep] Poll delay implementation.
 * @returns {object} NightmareRunner-compatible client.
 */
export function createNightmareBrowserClient(
  tokenStore,
  token,
  sleep = defaultSleep,
  { subscribe, checkRunning = () => {} } = {},
) {
  const tokenId = String(token.id);
  const handlers = new Map();
  let boundClient = null;
  let boundCleanups = [];
  let createdConnection = false;

  const clearBoundClient = () => {
    for (const cleanup of boundCleanups) {
      try {
        cleanup();
      } catch {
        // Ignore listener cleanup failures from a replaced client.
      }
    }
    boundCleanups = [];
    boundClient = null;
  };

  const bindClient = () => {
    const client = tokenStore.getWebSocketClient(tokenId);
    if (!client || client === boundClient) return;
    clearBoundClient();
    boundClient = client;
    if (typeof client.on !== "function") return;
    for (const [event, eventHandlers] of handlers.entries()) {
      for (const handler of eventHandlers) {
        boundCleanups.push(client.on(event, handler));
      }
    }
  };

  const client = {
    tokenId,
    get connected() {
      return tokenStore.getWebSocketStatus(tokenId) === "connected";
    },
    async connect(timeoutMs = 15_000) {
      checkRunning();
      bindClient();
      if (this.connected) return;
      createdConnection = true;
      await tokenStore.createWebSocketConnection(
        tokenId,
        token.token,
        token.wsUrl,
      );
      bindClient();
      const deadline =
        Date.now() + Math.max(1_000, Number(timeoutMs) || 15_000);
      while (Date.now() < deadline) {
        checkRunning();
        if (this.connected) {
          bindClient();
          return;
        }
        const status = tokenStore.getWebSocketStatus(tokenId);
        if (status === "error") {
          throw new Error(
            tokenStore.wsConnections?.[tokenId]?.lastError?.error ||
              `${token.name || tokenId} 连接失败`,
          );
        }
        await sleep(250);
      }
      throw new Error(`${token.name || tokenId} 连接超时`);
    },
    disconnect() {
      clearBoundClient();
      if (createdConnection) {
        createdConnection = false;
        tokenStore.closeWebSocketConnection(tokenId);
      }
    },
    send(cmd, params = {}) {
      checkRunning();
      bindClient();
      if (!this.connected) {
        throw new Error(`WebSocket未连接 [${tokenId}]`);
      }
      return tokenStore.sendMessage(tokenId, cmd, params);
    },
    sendWithPromise(cmd, params = {}, timeoutMs = 5_000) {
      checkRunning();
      bindClient();
      if (!this.connected) {
        return Promise.reject(new Error(`WebSocket未连接 [${tokenId}]`));
      }
      return tokenStore.sendMessageWithPromise(tokenId, cmd, params, timeoutMs);
    },
    on(event, handler) {
      const key = String(event || "").toLowerCase();
      if (!key || typeof handler !== "function") return () => {};
      if (subscribe) return subscribe(key, tokenId, handler);
      const listeners = handlers.get(key) || new Set();
      listeners.add(handler);
      handlers.set(key, listeners);
      const existingClient = boundClient;
      bindClient();
      if (
        existingClient &&
        existingClient === boundClient &&
        typeof boundClient?.on === "function"
      ) {
        boundCleanups.push(boundClient.on(key, handler));
      }
      return () => {
        listeners.delete(handler);
        if (listeners.size === 0) handlers.delete(key);
        clearBoundClient();
        bindClient();
      };
    },
  };

  return client;
}
